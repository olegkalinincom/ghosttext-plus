import {promisify} from 'node:util';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {execFile} from 'node:child_process';
import process from 'node:process';
import {type IncomingMessage} from 'node:http';
import * as vscode from 'vscode';
import {type WebSocket} from 'ws';
import filenamify from 'filenamify';
import * as codelens from './codelens.js';
import {documents} from './state.js';
import {Eaddrinuse, startServer, stopServer} from './server.js';
import {registerCommand, type Subscriptions} from './vscode.js';

/** When the browser sends new content, the editor should not detect this "change" event and echo it */
let updateFromBrowserInProgress = false;

const exec = promisify(execFile);
let context: vscode.ExtensionContext;

function bringEditorToFront() {
	if (process.platform === 'darwin') {
		const appName = vscode.env.appName?.includes('Cursor')
			? 'Cursor'
			: 'Visual Studio Code';
		void exec('osascript', ['-e', `tell application "${appName}" to activate`]);
	}
}

// Debounced save via VS Code API (keeps VS Code's file tracking in sync)
const pendingSaves = new Map<string, ReturnType<typeof setTimeout>>();
function debouncedSave(doc: vscode.TextDocument) {
	if (doc.isUntitled) return;
	const key = doc.uri.toString();
	const existing = pendingSaves.get(key);
	if (existing) clearTimeout(existing);
	pendingSaves.set(key, setTimeout(async () => {
		pendingSaves.delete(key);
		if (!doc.isClosed) {
			// Suppress onLocalEdit during save so formatters don't echo to browser
			updateFromBrowserInProgress = true;
			await doc.save();
			updateFromBrowserInProgress = false;
		}
	}, 300));
}

function getSaveDirectory(): string {
	const configured = vscode.workspace.getConfiguration('ghostText').get<string>('saveDirectory');
	if (configured && configured.trim()) {
		return configured.replace(/^~/, os.homedir());
	}

	return path.join(os.homedir(), '.ghosttext');
}

type Tab = {document: vscode.TextDocument; editor: vscode.TextEditor};

async function initView(title: string, socket: WebSocket) {
	const saveDir = getSaveDirectory();
	fs.mkdirSync(saveDir, {recursive: true});

	const safeName = filenamify(title.trim(), {replacement: '-', maxLength: 80}) || 'untitled';
	const ext = getFileExtension();
	const ts = Date.now();
	const filename = `${safeName}-${ts}.${ext}`;
	const filePath = path.join(saveDir, filename);

	fs.writeFileSync(filePath, '', 'utf-8');
	const fileUri = vscode.Uri.file(filePath);
	const document = await vscode.workspace.openTextDocument(fileUri);
	const editor = await vscode.window.showTextDocument(document, {
		viewColumn: vscode.ViewColumn.Active,
		preview: false,
	});

	bringEditorToFront();
	const uriString = fileUri.toString();
	documents.set(uriString, {
		uri: uriString,
		document,
		editor,
		socket,
	});
	documents.onRemove(async (removedUriString) => {
		if (uriString === removedUriString) {
			// Mark document as clean so VS Code won't prompt "Save?"
			try {
				await vscode.window.showTextDocument(document, {preserveFocus: true});
				await vscode.commands.executeCommand('workbench.action.files.revert');
			} catch { /* document already closed */ }

			// Close the editor tab
			for (const tabGroup of vscode.window.tabGroups.all) {
				for (const tab of tabGroup.tabs) {
					if (tab.input instanceof vscode.TabInputText
						&& tab.input.uri.toString() === uriString) {
						await vscode.window.tabGroups.close(tab);
					}
				}
			}

			// Delete the temporary file, then close socket
			try { fs.unlinkSync(filePath); } catch { /* already deleted */ }
			socket.close();
		}
	});
	return {document, editor};
}

function openConnection(socket: WebSocket, request: IncomingMessage) {
	// Only the background page can connect to this server
	try {
		if (!new URL(request.headers.origin!).protocol.endsWith('extension:')) {
			socket.close();
			return;
		}
	} catch {
		socket.close();
		return;
	}

	let tab: Promise<Tab>;

	socket.on('close', async () => {
		const {document} = await tab;
		documents.delete(document.uri.toString());
	});

	// Listen for incoming messages on the WebSocket
	// Don't `await` anything before this or else it might come too late
	socket.on('message', async (rawMessage) => {
		const {text, selections, title} = JSON.parse(String(rawMessage)) as {
			text: string;
			title: string;
			selections: Array<{start: number; end: number}>;
		};

		tab ??= initView(title, socket);
		const {document, editor} = await tab;

		// When a message is received, replace the document content with the message
		const edit = new vscode.WorkspaceEdit();
		edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), text);

		updateFromBrowserInProgress = true;
		await vscode.workspace.applyEdit(edit);
		updateFromBrowserInProgress = false;

		// Auto-save to disk so AI agents see current content
		debouncedSave(document);

		editor.selections = selections.map(
			(selection) =>
				new vscode.Selection(
					document.positionAt(selection.start),
					document.positionAt(selection.end),
				),
		);
	});
}

function getFileExtension(): string {
	// Use || to set the default or else an empty field will override it
	// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
	return vscode.workspace.getConfiguration('ghostText').get('fileExtension') || 'ghosttext';
}

function mapEditorSelections(
	document: vscode.TextDocument,
	selections: readonly vscode.Selection[],
) {
	return selections.map((selection) => ({
		start: document.offsetAt(selection.start),
		end: document.offsetAt(selection.end),
	}));
}

function onDisconnectCommand(
	uriString: string | undefined = vscode.window.activeTextEditor?.document.uri.toString(),
) {
	if (uriString) {
		documents.delete(uriString);
	}
}

async function onDocumentClose(closedDocument: vscode.TextDocument) {
	// https://github.com/fregante/GhostText-for-VSCode/issues/2
	if (closedDocument.isClosed) {
		documents.delete(closedDocument.uri.toString());
	}
}

async function onLocalSelection(event: vscode.TextEditorSelectionChangeEvent) {
	const document = event.textEditor.document;
	const field = documents.get(document.uri.toString());
	if (!field) {
		return;
	}

	const content = document.getText();
	const selections = mapEditorSelections(document, field.editor.selections);
	field.socket.send(JSON.stringify({text: content, selections}));
}

async function onConfigurationChange(event: vscode.ConfigurationChangeEvent) {
	if (event.affectsConfiguration('ghostText.serverPort')) {
		await startServer(context.subscriptions, openConnection);
	}
}

async function onLocalEdit(event: vscode.TextDocumentChangeEvent) {
	if (updateFromBrowserInProgress || event.contentChanges.length === 0) {
		return;
	}

	const document = event.document;
	const field = documents.get(document.uri.toString());
	if (!field) {
		return;
	}

	const content = document.getText();
	const selections = mapEditorSelections(document, field.editor.selections);
	field.socket.send(JSON.stringify({text: content, selections}));
}

function registerListeners(subscriptions: Subscriptions) {
	const setup = [null, subscriptions] as const;

	codelens.activate(subscriptions);
	// Watch for changes to the HTTP port option
	// This event is already debounced
	vscode.workspace.onDidChangeConfiguration(onConfigurationChange, ...setup);
	vscode.workspace.onDidCloseTextDocument(onDocumentClose, ...setup);
	vscode.window.onDidChangeTextEditorSelection(onLocalSelection, ...setup);
	vscode.workspace.onDidChangeTextDocument(onLocalEdit, ...setup);
	registerCommand('ghostText.disconnect', onDisconnectCommand, subscriptions);
	registerCommand('ghostText.stopServer', stopServer, subscriptions);
	registerCommand(
		'ghostText.startServer',
		async () => {
			await startServer(subscriptions, openConnection);
		},
		subscriptions,
	);
}

export async function activate(_context: vscode.ExtensionContext) {
	// Set global
	context = _context;
	const {subscriptions} = context;

	// Listen to commands before starting the server
	registerListeners(subscriptions);

	try {
		await startServer(subscriptions, openConnection);
	} catch (error: unknown) {
		if (error instanceof Eaddrinuse) {
			return;
		}

		throw error;
	}

	subscriptions.push({
		dispose() {
			documents.clear();
		},
	});
}
