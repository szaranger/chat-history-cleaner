# Chat History Cleaner

A Cursor and VS Code extension that watches AI chat storage in the Status Bar, alerts you when it grows past a configurable threshold, and prunes old history after the editor exits.

Homepage: https://szaranger.github.io/chat-history-cleaner/

Install from Open VSX / Cursor: `szaranger.chat-history-cleaner`

This is a VS Code-style extension (VSIX), not a Cursor agent plugin.

Author: Sean Amarasinghe

## Features

* **Status Bar Monitor:** In Cursor, displays the combined size of `state.vscdb`, WAL/SHM sidecars, and `state.vscdb.backup`. In VS Code, displays chat sessions, Copilot transcripts, and session databases. The value refreshes every minute.
* **Threshold Alerts:** Highlights the Status Bar and prompts you when storage exceeds a configurable size (default: `2 GB` in Cursor, `0.5 GB` in VS Code).
* **Retention-Based Pruning:** In Cursor, uses `composerHeaders.lastUpdatedAt` to delete expired chats, related bubbles/checkpoints/diffs, and unreferenced `agentKv:blob` rows. In VS Code, uses `chat.ChatSessionStore.index` timestamps to delete expired `chatSessions`, edit snapshots, and Copilot transcripts. Recent threads, settings, keybindings, and extensions are kept.
* **Deep Clean Mode:** Wipes AI chat history for the current editor, then vacuums the related SQLite databases. Settings and auth rows are left in place.
* **Optional Log Cleanup:** Off by default. When enabled, deletes only expired `*.log` files under `workspaceStorage/`, editor logs, and Cursor's `~/.cursor/projects/` and `~/.cursor/chats/`. Workspace databases and `workspace.json` are never removed.
* **Safe Detached Worker:** Checks free disk space before quitting, waits for the editor to release its files, writes a backup, verifies cleanup, and relaunches only after success or a restored backup.

Cursor 3.35 also includes an Application storage view. This extension focuses on retention pruning and reclaiming unreferenced agent blobs.

---

## Build & Install

### Prerequisites
* Node.js (v20+) and `pnpm` or `npm`

### Install from Open VSX / Cursor
```bash
cursor --install-extension szaranger.chat-history-cleaner
```

Open VSX: https://open-vsx.org/extension/szaranger/chat-history-cleaner

VS Code users should install the VSIX below until the extension is published to the Visual Studio Marketplace.

### Build `.vsix` Package
```bash
pnpm install
pnpm compile
pnpm package
```

### Install into Cursor
```bash
cursor --install-extension chat-history-cleaner-0.4.1.vsix --force
```

### Install into VS Code
```bash
code --install-extension chat-history-cleaner-0.4.1.vsix --force
```

If your CLI is installed under another name, use that command instead, or open **Extensions** → `...` menu → **Install from VSIX...** and select the generated `.vsix` file.

After install, run **Developer: Reload Window**. Cursor does not load a newly installed VSIX into windows that were already open.

In Cursor's Agents Window, the VS Code status bar item may be missing. Open **File → Open Editor Window**, or run **Chat History Cleaner: Open Actions Menu** from the Command Palette.

---

## Usage

1. Reload the window after install.
2. Open the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`) and run `Chat History Cleaner: Open Actions Menu`.
3. If the editor status bar is visible, you can also click **`Cursor DB: X.XX GB`** or **`VS Code Chat: X.XX MB`**.

![Click the status bar item to open the actions menu](docs/usage-status-bar.gif)

![Open the actions menu from the Command Palette](docs/usage-menu.gif)

![Prune stops if there is not enough free disk space for a backup](docs/usage-confirm.gif)

![Change retention days and the warning threshold in Extension Settings](docs/usage-settings.gif)

Other commands:

* `Chat History Cleaner: Prune Old History & Quit`
* `Chat History Cleaner: Deep Clean All AI History & Quit`
* `Chat History Cleaner: Refresh Storage Size`

Cleanup needs roughly twice the targeted storage size in free disk space so the worker can keep a backup. If the disk is too full, the extension stops before quitting and reports how much space is free.

In VS Code, prune skips sessions marked with pending chat edits. Deep clean removes those sessions as well.

---

## Extension Settings

Configure under **Settings → Extensions → Chat History Cleaner** (or in `settings.json`):

| Setting | Default | Description |
| :--- | :--- | :--- |
| `chatHistoryCleaner.retentionDays` | `7` | Number of days of chat/agent history to keep when pruning. |
| `chatHistoryCleaner.warningThresholdGB` | `2` | Size threshold (in GB) before showing a bloat warning. Set to `0` to disable. If unset, VS Code uses `0.5`. |
| `chatHistoryCleaner.cleanExternalDirs` | `false` | Also delete expired `*.log` files in `workspaceStorage`, editor logs, and Cursor project/chat folders. |
| `chatHistoryCleaner.autoRelaunch` | `true` | Reopen the editor after a successful cleanup or a restored backup. |
| `chatHistoryCleaner.showProgressTerminal` | `true` | Open a progress terminal window while cleaning chat history. |

---

## Safety & Recovery

1. **Disk Space Check:** Cleanup will not quit the editor unless there is enough free space for a backup.
2. **Lock Wait:** The worker waits for the editor parent process to exit and for storage files to accept a write lock.
3. **Backup:** Cursor cleanup copies `state.vscdb` and any `-wal` / `-shm` sidecars. VS Code cleanup copies chat session files, workspace indexes, and Copilot/agent databases.
4. **Integrity Check:** Cursor cleanup keeps the backup until `PRAGMA integrity_check` succeeds.
5. **Failure Recovery:** If cleanup fails, the worker restores the safety copy when possible and writes details to `chat-history-cleaner-error.log`. If restore also fails, the backup files are left in `globalStorage` and the editor is not relaunched automatically.
