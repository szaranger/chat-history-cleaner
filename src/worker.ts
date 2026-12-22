import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { dbFootprintBytes, formatBytes, getFreeBytes, requiredCleanupBytes } from './bytes';
import { checkpointAndVacuum, cleanDatabase, integrityOk, type CleanupMode, type SqlDatabase } from './dbCleaner';
import { wrapSqlJs } from './sqlJsAdapter';
import { pruneAllowlistedLogs } from './dirCleaner';
import { detectHost, editorLabel, type EditorHost } from './host';
import {
  cleanVscodeChatHistory,
  createVscodeBackup,
  removeVscodeBackup,
  restoreVscodeBackup,
} from './vscodeChatCleaner';
import { requiredVscodeCleanupBytes, vscodeChatFootprintBytes, vscodeUserDir } from './vscodeChatSize';
import {
  createWalAwareBackup,
  removeBackup,
  restoreWalAwareBackup,
  waitForPidExit,
  type BackupSet,
} from './safety';

const SQLJS_MAX_BYTES = 256 * 1024 * 1024;
const EXIT_TIMEOUT_MS = 5 * 60 * 1000;
const LOCK_TIMEOUT_MS = 2 * 60 * 1000;

const args = process.argv.slice(2);
const getArg = (prefix: string) => {
  const match = args.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
};

const parentPid = Number(getArg('--pid='));
const globalDir = getArg('--global-dir=')!;
const mode = (getArg('--mode=') || 'prune') as CleanupMode;
const days = Number(getArg('--days=') || '7');
const cleanAllDirs = args.includes('--all-dirs');
const relaunchExec = getArg('--relaunch-exec=');
const skipWait = args.includes('--skip-wait');
const hostArg = getArg('--host=');
const host: EditorHost =
  hostArg === 'vscode' || hostArg === 'cursor'
    ? hostArg
    : getArg('--app-name=')
      ? detectHost(getArg('--app-name='))
      : 'cursor';
const editorName = editorLabel(host);

function notifyOS(title: string, message: string) {
  try {
    const platform = os.platform();
    if (platform === 'darwin') {
      execFileSync('osascript', ['-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`]);
    } else if (platform === 'linux') {
      execFileSync('notify-send', [title, message]);
    } else if (platform === 'win32') {
      const safe = `${title}: ${message}`.replace(/'/g, "''");
      const ps = `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; $t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(1); $t.GetElementsByTagName('text')[0].AppendChild($t.CreateTextNode('${safe}')) > $null; [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Chat History Cleaner').Show($t)`;
      execFileSync('powershell', ['-NoProfile', '-Command', ps]);
    }
  } catch {
    // Ignore if notifications are disabled
  }
}

function relaunchEditor(execPath: string) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;

  if (os.platform() === 'darwin' && execPath.includes('.app/')) {
    const appBundlePath = execPath.slice(0, execPath.indexOf('.app/') + 4);
    const child = spawn('open', ['-a', appBundlePath], {
      detached: true,
      stdio: 'ignore',
      env: cleanEnv,
    });
    child.unref();
    return;
  }

  const child = spawn(execPath, [], {
    detached: true,
    stdio: 'ignore',
    env: cleanEnv,
  });
  child.unref();
}

async function openNativeDb(dbPath: string): Promise<SqlDatabase & { close(): void }> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  return db as unknown as SqlDatabase & { close(): void };
}

async function waitForDbUnlock(dbPath: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const db = await openNativeDb(dbPath);
      try {
        db.exec('BEGIN IMMEDIATE;');
        db.exec('ROLLBACK;');
        return;
      } finally {
        db.close();
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`Timed out waiting for ${editorName} to release state.vscdb.`);
}

async function cleanWithSqlJs(dbPath: string, cutoffMs: number): Promise<void> {
  const size = fs.statSync(dbPath).size;
  if (size > SQLJS_MAX_BYTES) {
    throw new Error(
      `state.vscdb is ${formatBytes(size)}; refusing in-memory sql.js fallback above ${formatBytes(SQLJS_MAX_BYTES)}.`
    );
  }

  const vendoredJs = path.join(__dirname, '..', 'vendor', 'sql-wasm.js');
  const vendoredWasm = path.join(__dirname, '..', 'vendor', 'sql-wasm.wasm');
  const initSqlJs = fs.existsSync(vendoredJs)
    ? require(vendoredJs)
    : (await import('sql.js')).default;
  const wasmPath = fs.existsSync(vendoredWasm)
    ? vendoredWasm
    : require.resolve('sql.js/dist/sql-wasm.wasm');
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  const db = new SQL.Database(fs.readFileSync(dbPath));
  try {
    cleanDatabase(wrapSqlJs(db), mode, cutoffMs);
    db.run('VACUUM;');
    fs.writeFileSync(dbPath, Buffer.from(db.export()));
  } finally {
    db.close();
  }
}

async function cleanDatabaseFile(dbPath: string, cutoffMs: number): Promise<void> {
  try {
    const db = await openNativeDb(dbPath);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      cleanDatabase(db, mode, cutoffMs);
      checkpointAndVacuum(db);
      if (!integrityOk(db)) {
        throw new Error('SQLite integrity_check failed after cleanup.');
      }
    } finally {
      db.close();
    }
  } catch (nativeErr) {
    const message = nativeErr instanceof Error ? nativeErr.message : String(nativeErr);
    if (message.includes('integrity_check') || fs.statSync(dbPath).size > SQLJS_MAX_BYTES) {
      throw nativeErr;
    }
    console.log(`Native SQLite unavailable (${message}); trying sql.js fallback...`);
    await cleanWithSqlJs(dbPath, cutoffMs);
  }
}

function writeReceipt(receiptPath: string, errorPath: string, freedBytes: number, afterBytes: number) {
  fs.writeFileSync(receiptPath, JSON.stringify({ freedBytes, afterBytes, mode, timestamp: Date.now() }));
  if (fs.existsSync(errorPath)) fs.unlinkSync(errorPath);
}

async function waitForEditor(dbPath: string) {
  if (!skipWait) {
    console.log(`[1/6] Waiting for ${editorName} to close...`);
    await waitForPidExit(parentPid, EXIT_TIMEOUT_MS);
    if (fs.existsSync(dbPath)) await waitForDbUnlock(dbPath, LOCK_TIMEOUT_MS);
  } else {
    console.log(`[1/6] Skipping ${editorName} exit wait.`);
  }
}

async function runCursorCleanup(receiptPath: string, errorPath: string, cutoffMs: number) {
  const dbPath = path.join(globalDir, 'state.vscdb');
  const backupTwin = path.join(globalDir, 'state.vscdb.backup');

  await waitForEditor(dbPath);

  if (!fs.existsSync(dbPath)) {
    console.log('Database not found. Exiting.');
    return { succeeded: true, restored: false };
  }

  const needed = requiredCleanupBytes(globalDir);
  const free = getFreeBytes(globalDir);
  if (free < needed) {
    throw new Error(
      `Not enough free disk space for backup and VACUUM. Need about ${formatBytes(needed)}, have ${formatBytes(free)}.`
    );
  }

  const beforeBytes = dbFootprintBytes(globalDir);
  console.log(`[2/6] Creating WAL-aware safety backup (${formatBytes(beforeBytes)})...`);
  const backup: BackupSet = createWalAwareBackup(globalDir);
  let succeeded = false;
  let restored = false;

  try {
    console.log(`[3/6] Checkpointing WAL and cleaning database (mode: ${mode})...`);
    await cleanDatabaseFile(dbPath, cutoffMs);

    let extraFreed = 0;
    if (cleanAllDirs) {
      console.log('[4/6] Cleaning allowlisted log files only...');
      const effectiveCutoff = mode === 'deep' ? Date.now() : cutoffMs;
      const userDir = path.dirname(globalDir);
      const dotCursor = path.join(os.homedir(), '.cursor');
      extraFreed += pruneAllowlistedLogs(path.join(userDir, 'workspaceStorage'), effectiveCutoff);
      extraFreed += pruneAllowlistedLogs(path.join(dotCursor, 'projects'), effectiveCutoff);
      extraFreed += pruneAllowlistedLogs(path.join(dotCursor, 'chats'), effectiveCutoff);
    } else {
      console.log('[4/6] Skipping external directory cleanup.');
    }

    if (fs.existsSync(backupTwin)) fs.unlinkSync(backupTwin);

    const afterBytes = dbFootprintBytes(globalDir);
    const freedBytes = Math.max(0, beforeBytes - afterBytes + extraFreed);
    writeReceipt(receiptPath, errorPath, freedBytes, afterBytes);

    console.log(`[5/6] Integrity check passed. Reclaimed ${formatBytes(freedBytes)}.`);
    notifyOS('Chat History Cleaner', `Done! Reclaimed ${formatBytes(freedBytes)}.`);
    removeBackup(backup);
    succeeded = true;
    console.log('[6/6] Cleanup finished.');
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    console.error('Cleanup failed:', message);
    fs.writeFileSync(errorPath, message);
    try {
      restoreWalAwareBackup(globalDir, backup);
      restored = true;
      console.error(`Restored database from ${backup.db}`);
    } catch (restoreErr) {
      console.error('Failed to restore safety backup:', restoreErr);
      console.error(`Backup preserved at ${backup.db}`);
    }
    notifyOS('Chat History Cleaner', 'Cleanup encountered an error. Check error log in globalStorage.');
  }

  return { succeeded, restored };
}

async function runVscodeCleanup(receiptPath: string, errorPath: string, cutoffMs: number) {
  const dbPath = path.join(globalDir, 'state.vscdb');
  await waitForEditor(dbPath);

  const needed = requiredVscodeCleanupBytes(globalDir);
  const free = getFreeBytes(globalDir);
  if (free < needed) {
    throw new Error(
      `Not enough free disk space for backup. Need about ${formatBytes(needed)}, have ${formatBytes(free)}.`
    );
  }

  const beforeBytes = vscodeChatFootprintBytes(globalDir);
  console.log(`[2/6] Creating chat-history safety backup (${formatBytes(beforeBytes)})...`);
  const backupRoot = createVscodeBackup(globalDir);
  let succeeded = false;
  let restored = false;

  try {
    console.log(`[3/6] Pruning VS Code chat history (mode: ${mode})...`);
    const stats = cleanVscodeChatHistory(globalDir, mode, cutoffMs);
    console.log(`Removed ${stats.deletedSessions} chat sessions.`);

    let extraFreed = 0;
    if (cleanAllDirs) {
      console.log('[4/6] Cleaning allowlisted log files only...');
      const effectiveCutoff = mode === 'deep' ? Date.now() : cutoffMs;
      const userDir = vscodeUserDir(globalDir);
      extraFreed += pruneAllowlistedLogs(path.join(userDir, 'workspaceStorage'), effectiveCutoff);
      extraFreed += pruneAllowlistedLogs(path.join(path.dirname(userDir), 'logs'), effectiveCutoff);
    } else {
      console.log('[4/6] Skipping external directory cleanup.');
    }

    const afterBytes = vscodeChatFootprintBytes(globalDir);
    const freedBytes = Math.max(0, beforeBytes - afterBytes + extraFreed);
    writeReceipt(receiptPath, errorPath, freedBytes, afterBytes);

    console.log(`[5/6] Cleanup finished. Reclaimed ${formatBytes(freedBytes)}.`);
    notifyOS('Chat History Cleaner', `Done! Reclaimed ${formatBytes(freedBytes)}.`);
    removeVscodeBackup(backupRoot);
    succeeded = true;
    console.log('[6/6] Cleanup finished.');
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    console.error('Cleanup failed:', message);
    fs.writeFileSync(errorPath, message);
    try {
      restoreVscodeBackup(globalDir, backupRoot);
      restored = true;
      console.error(`Restored chat history from ${backupRoot}`);
    } catch (restoreErr) {
      console.error('Failed to restore safety backup:', restoreErr);
      console.error(`Backup preserved at ${backupRoot}`);
    }
    notifyOS('Chat History Cleaner', 'Cleanup encountered an error. Check error log in globalStorage.');
  }

  return { succeeded, restored };
}

async function run() {
  console.log('=== Chat History Cleaner ===');
  if (!globalDir) throw new Error('Missing --global-dir.');

  const receiptPath = path.join(globalDir, 'chat-history-cleaner-receipt.json');
  const errorPath = path.join(globalDir, 'chat-history-cleaner-error.log');
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;

  const result =
    host === 'vscode'
      ? await runVscodeCleanup(receiptPath, errorPath, cutoffMs)
      : await runCursorCleanup(receiptPath, errorPath, cutoffMs);

  if (relaunchExec && (result.succeeded || result.restored)) {
    console.log(`Relaunching ${editorName}...`);
    relaunchEditor(relaunchExec);
  } else if (relaunchExec) {
    console.log(`Leaving ${editorName} closed because cleanup and restore both failed.`);
  }

  if (!result.succeeded) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
