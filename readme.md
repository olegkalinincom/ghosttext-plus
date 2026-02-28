# GhostText+

Fork of [GhostText for VS Code](https://github.com/fregante/GhostText-for-VSCode) that saves to **real files on disk** instead of untitled virtual buffers.

## Why this fork?

The original GhostText creates `untitled://` virtual documents. This means:

- AI agents (Cursor, Copilot) can't see the content — there's no file on disk
- Pressing Cmd+S breaks the connection (VS Code changes the document URI)
- Extensions that work with files (prettier, eslint) don't work

GhostText+ fixes all of this by saving to real `file://` documents in `~/.ghosttext/`.

## What's different

- Files saved to `~/.ghosttext/` with unique timestamped names
- Cmd+S works without breaking the connection
- AI agents can read and edit the file
- On disconnect: editor tab closes and file is deleted automatically
- macOS: detects Cursor vs VS Code for window focus

## Install

1. Download the latest `.vsix` from [Releases](https://github.com/olegkalinincom/ghosttext-plus/releases)
2. Install:

```bash
# Remove original GhostText if installed, then install the fork
cursor --uninstall-extension fregante.ghost-text
cursor --install-extension ghosttext-plus-1.5.0.vsix
```

Or in VS Code/Cursor: `Cmd+Shift+P` → "Extensions: Install from VSIX..."

### Build from source (optional)

Only needed if you modify the code:

```bash
git clone https://github.com/olegkalinincom/ghosttext-plus.git
cd ghosttext-plus
npm install
npm run build
npx @vscode/vsce package --allow-missing-repository
```

## Usage

1. Install [GhostText browser extension](https://ghosttext.fregante.com) (Chrome/Firefox) — the original, unmodified
2. Open a page with a textarea
3. Click the GhostText icon in the browser
4. Edit in your IDE — changes sync both ways in real time

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `ghostText.serverPort` | `4001` | WebSocket server port |
| `ghostText.fileExtension` | `ghosttext` | File extension (use `html` or `tpl` for syntax highlighting) |
| `ghostText.saveDirectory` | `~/.ghosttext` | Directory for temporary files |

## Based on

[fregante/GhostText-for-VSCode](https://github.com/fregante/GhostText-for-VSCode) v1.4.1 — only `source/extension.ts` and `package.json` are modified.

## License

MIT — see [license.txt](license.txt). Original code by [Federico Brigante](https://github.com/fregante).
