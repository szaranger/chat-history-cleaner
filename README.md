# Chat History Cleaner

A Cursor and VS Code extension that watches AI chat storage in the Status Bar, alerts you when it grows past a configurable threshold, and prunes old history after the editor exits.

Homepage: https://szaranger.github.io/cursor-cache-cleaner/

Install from Open VSX / Cursor: `szaranger.cursor-cache-cleaner`

This is a VS Code-style extension (VSIX), not a Cursor agent plugin.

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

### Build `.vsix` Package
```bash
pnpm install
pnpm compile
pnpm package
```

### Install into Cursor
```bash
cursor --install-extension cursor-cache-cleaner-0.4.0.vsix --force
```

### Install into VS Code
```bash
code --install-extension cursor-cache-cleaner-0.4.0.vsix --force
```

If your CLI is installed under another name, use that command instead, or open **Extensions** → `...` menu → **Install from VSIX...** and select the generated `.vsix` file.

---

## Usage

* **Status Bar:** Click **`Cursor DB: X.XX GB`** or **`VS Code Chat: X.XX MB`** in the bottom-right Status Bar to open the QuickPick menu.
* **Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`):**
  * `Chat History Cleaner: Open Actions Menu`
  * `Chat History Cleaner: Prune Old History & Quit`
  * `Chat History Cleaner: Deep Clean All AI History & Quit`
  * `Chat History Cleaner: Refresh Storage Size`

Cleanup needs roughly twice the targeted storage size in free disk space so the worker can keep a backup.

In VS Code, prune skips sessions marked with pending chat edits. Deep clean removes those sessions as well.

---

## Extension Settings

Configure under **Settings → Extensions → Chat History Cleaner** (or in `settings.json`):

| Setting | Default | Description |
| :--- | :--- | :--- |
| `cursorCacheCleaner.retentionDays` | `7` | Number of days of chat/agent history to keep when pruning. |
| `cursorCacheCleaner.warningThresholdGB` | `2` | Size threshold (in GB) before showing a bloat warning. Set to `0` to disable. If unset, VS Code uses `0.5`. |
| `cursorCacheCleaner.cleanExternalDirs` | `false` | Also delete expired `*.log` files in `workspaceStorage`, editor logs, and Cursor project/chat folders. |
| `cursorCacheCleaner.autoRelaunch` | `true` | Reopen the editor after a successful cleanup or a restored backup. |
| `cursorCacheCleaner.showProgressTerminal` | `true` | Open a progress terminal window while cleaning chat history. |

---

## Safety & Recovery

1. **Disk Space Check:** Cleanup will not quit the editor unless there is enough free space for a backup.
2. **Lock Wait:** The worker waits for the editor parent process to exit and for storage files to accept a write lock.
3. **Backup:** Cursor cleanup copies `state.vscdb` and any `-wal` / `-shm` sidecars. VS Code cleanup copies chat session files, workspace indexes, and Copilot/agent databases.
4. **Integrity Check:** Cursor cleanup keeps the backup until `PRAGMA integrity_check` succeeds.
5. **Failure Recovery:** If cleanup fails, the worker restores the safety copy when possible and writes details to `cursor-cache-cleaner-error.log`. If restore also fails, the backup files are left in `globalStorage` and the editor is not relaunched automatically.
