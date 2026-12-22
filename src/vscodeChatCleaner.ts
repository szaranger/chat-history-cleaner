import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathSize } from './bytes';
import type { CleanupMode, SqlDatabase } from './dbCleaner';
import { vscodeChatFootprintBytes, vscodeUserDir } from './vscodeChatSize';

const INDEX_KEY = 'chat.ChatSessionStore.index';
const SESSION_FILE_RE = /^[0-9a-fA-F-]{8,}\.(jsonl|json)$/;

export interface VscodeCleanupStats {
  deletedSessions: number;
  deletedFiles: number;
  rewrittenIndexes: number;
}

interface ChatIndexEntry {
  sessionId?: string;
  lastMessageDate?: number;
  hasPendingEdits?: boolean;
  timing?: { created?: number; lastRequestEnded?: number };
}

interface ChatIndex {
  version?: number;
  entries?: Record<string, ChatIndexEntry>;
}

interface SqlHandle extends SqlDatabase {
  close(): void;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return value == null ? '' : String(value);
}

function tableExists(db: SqlDatabase, name: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
    | { name?: string }
    | undefined;
  return Boolean(row?.name);
}

function copyPath(from: string, to: string): void {
  const stat = fs.statSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from)) {
      copyPath(path.join(from, entry), path.join(to, entry));
    }
    return;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function removePath(targetPath: string): number {
  if (!fs.existsSync(targetPath)) return 0;
  const size = pathSize(targetPath);
  fs.rmSync(targetPath, { recursive: true, force: true });
  return size;
}

function listWorkspaceDirs(userDir: string): string[] {
  const root = path.join(userDir, 'workspaceStorage');
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name));
}

function sessionIdFromName(fileName: string): string | undefined {
  if (!SESSION_FILE_RE.test(fileName)) return undefined;
  return fileName.replace(/\.(jsonl|json)$/i, '');
}

function collectSessionIds(workspaceDir: string): Set<string> {
  const ids = new Set<string>();
  const addFromDir = (dir: string, filesOnly: boolean) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (filesOnly) {
        const id = sessionIdFromName(entry.name);
        if (id) ids.add(id);
      } else if (entry.isDirectory() || entry.isFile()) {
        ids.add(entry.name.replace(/\.(jsonl|json)$/i, ''));
      }
    }
  };

  addFromDir(path.join(workspaceDir, 'chatSessions'), true);
  addFromDir(path.join(workspaceDir, 'chatEditingSessions'), false);
  const copilotDir = path.join(workspaceDir, 'GitHub.copilot-chat');
  addFromDir(path.join(copilotDir, 'transcripts'), true);
  addFromDir(path.join(copilotDir, 'debug-logs'), false);
  addFromDir(path.join(copilotDir, 'chat-session-resources'), false);
  return ids;
}

function sessionTimestamp(entry: ChatIndexEntry | undefined, fallbackPath?: string): number {
  const lastMessageDate = Number(entry?.lastMessageDate);
  if (Number.isFinite(lastMessageDate) && lastMessageDate > 0) return lastMessageDate;
  const ended = Number(entry?.timing?.lastRequestEnded);
  if (Number.isFinite(ended) && ended > 0) return ended;
  const created = Number(entry?.timing?.created);
  if (Number.isFinite(created) && created > 0) return created;
  if (fallbackPath && fs.existsSync(fallbackPath)) {
    try {
      return fs.statSync(fallbackPath).mtimeMs;
    } catch {
      return 0;
    }
  }
  return 0;
}

function readChatIndex(db: SqlDatabase): ChatIndex {
  if (!tableExists(db, 'ItemTable')) return { version: 1, entries: {} };
  const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(INDEX_KEY) as { value?: unknown } | undefined;
  if (!row) return { version: 1, entries: {} };
  try {
    const parsed = JSON.parse(asString(row.value)) as ChatIndex;
    return { version: parsed.version || 1, entries: parsed.entries || {} };
  } catch {
    return { version: 1, entries: {} };
  }
}

function writeChatIndex(db: SqlDatabase, index: ChatIndex): void {
  if (!tableExists(db, 'ItemTable')) return;
  const value = JSON.stringify({ version: index.version || 1, entries: index.entries || {} });
  const existing = db.prepare('SELECT key FROM ItemTable WHERE key = ?').get(INDEX_KEY);
  if (existing) {
    db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(value, INDEX_KEY);
  } else {
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(INDEX_KEY, value);
  }
}

function sessionPaths(workspaceDir: string, sessionId: string): string[] {
  const copilotDir = path.join(workspaceDir, 'GitHub.copilot-chat');
  return [
    path.join(workspaceDir, 'chatSessions', `${sessionId}.jsonl`),
    path.join(workspaceDir, 'chatSessions', `${sessionId}.json`),
    path.join(workspaceDir, 'chatEditingSessions', sessionId),
    path.join(copilotDir, 'transcripts', `${sessionId}.jsonl`),
    path.join(copilotDir, 'transcripts', `${sessionId}.json`),
    path.join(copilotDir, 'debug-logs', sessionId),
    path.join(copilotDir, 'chat-session-resources', sessionId),
  ];
}

function expiredSessionIds(
  workspaceDir: string,
  index: ChatIndex,
  mode: CleanupMode,
  cutoffMs: number
): string[] {
  const ids = collectSessionIds(workspaceDir);
  for (const id of Object.keys(index.entries || {})) ids.add(id);

  const expired: string[] = [];
  for (const sessionId of ids) {
    const entry = index.entries?.[sessionId];
    if (mode !== 'deep' && entry?.hasPendingEdits) continue;
    if (mode === 'deep') {
      expired.push(sessionId);
      continue;
    }
    const fallback = sessionPaths(workspaceDir, sessionId).find((candidate) => fs.existsSync(candidate));
    const ts = sessionTimestamp(entry, fallback);
    if (ts > 0 && ts < cutoffMs) expired.push(sessionId);
  }
  return expired;
}

function deleteSessionFiles(workspaceDir: string, sessionId: string): number {
  let freed = 0;
  for (const target of sessionPaths(workspaceDir, sessionId)) {
    freed += removePath(target);
  }
  return freed;
}

function pruneSessionStore(db: SqlDatabase, mode: CleanupMode, cutoffMs: number, deletedIds: Set<string>): number {
  if (!tableExists(db, 'sessions')) return 0;
  const rows = db.prepare('SELECT id, updated_at, created_at FROM sessions').all() as Array<{
    id: string;
    updated_at?: string;
    created_at?: string;
  }>;

  const drop = new Set<string>();
  for (const row of rows) {
    if (mode === 'deep' || deletedIds.has(row.id)) {
      drop.add(row.id);
      continue;
    }
    const ts = Date.parse(row.updated_at || row.created_at || '');
    if (Number.isFinite(ts) && ts > 0 && ts < cutoffMs) drop.add(row.id);
  }

  const deleteById = (table: string, column: string) => {
    if (!tableExists(db, table)) return;
    try {
      const stmt = db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`);
      for (const id of drop) stmt.run(id);
    } catch {
      // Virtual tables or missing columns should not abort the rest of cleanup.
    }
  };

  deleteById('turns', 'session_id');
  deleteById('checkpoints', 'session_id');
  deleteById('session_files', 'session_id');
  deleteById('session_refs', 'session_id');
  deleteById('search_index', 'session_id');
  deleteById('sessions', 'id');
  return drop.size;
}

function sessionUriId(sessionUri: string): string {
  const slash = sessionUri.lastIndexOf('/');
  return slash >= 0 ? sessionUri.slice(slash + 1) : sessionUri;
}

function pruneAgentHost(db: SqlDatabase, mode: CleanupMode, cutoffMs: number, deletedIds: Set<string>): number {
  if (!tableExists(db, 'sessions')) return 0;
  const rows = db.prepare('SELECT session_uri, modified_time, start_time FROM sessions').all() as Array<{
    session_uri: string;
    modified_time?: number;
    start_time?: number;
  }>;

  const drop = new Set<string>();
  for (const row of rows) {
    const id = sessionUriId(row.session_uri);
    if (mode === 'deep' || deletedIds.has(id) || deletedIds.has(row.session_uri)) {
      drop.add(row.session_uri);
      continue;
    }
    const ts = Number(row.modified_time) || Number(row.start_time) || 0;
    if (ts > 0 && ts < cutoffMs) drop.add(row.session_uri);
  }

  const bySessionUri = [
    'chat_row_mirror',
    'session_chat_catalogs',
    'session_chat_state',
    'session_chats',
    'session_folder_state',
    'session_state',
    'session_state_values',
    'sessions_v2',
    'worktree_co_owners',
    'sessions',
  ];

  for (const sessionUri of drop) {
    if (tableExists(db, 'chats_v2')) {
      db.prepare('DELETE FROM chats_v2 WHERE owner_session_uri = ?').run(sessionUri);
    }
    for (const table of bySessionUri) {
      if (!tableExists(db, table)) continue;
      db.prepare(`DELETE FROM ${table} WHERE session_uri = ?`).run(sessionUri);
    }
  }
  return drop.size;
}

function openDb(dbPath: string): SqlHandle {
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  return db as unknown as SqlHandle;
}

function backupIfExists(from: string, backupRoot: string, relative: string): void {
  if (!fs.existsSync(from)) return;
  copyPath(from, path.join(backupRoot, relative));
}

export function createVscodeBackup(globalDir: string, stamp = Date.now()): string {
  const userDir = vscodeUserDir(globalDir);
  const backupRoot = path.join(globalDir, `chat-history-safe-copy-${stamp}`);
  fs.mkdirSync(backupRoot, { recursive: true });

  for (const workspaceDir of listWorkspaceDirs(userDir)) {
    const hash = path.basename(workspaceDir);
    backupIfExists(path.join(workspaceDir, 'state.vscdb'), backupRoot, path.join('workspaceStorage', hash, 'state.vscdb'));
    backupIfExists(path.join(workspaceDir, 'state.vscdb-wal'), backupRoot, path.join('workspaceStorage', hash, 'state.vscdb-wal'));
    backupIfExists(path.join(workspaceDir, 'state.vscdb-shm'), backupRoot, path.join('workspaceStorage', hash, 'state.vscdb-shm'));
    backupIfExists(path.join(workspaceDir, 'chatSessions'), backupRoot, path.join('workspaceStorage', hash, 'chatSessions'));
    backupIfExists(
      path.join(workspaceDir, 'chatEditingSessions'),
      backupRoot,
      path.join('workspaceStorage', hash, 'chatEditingSessions')
    );
    backupIfExists(
      path.join(workspaceDir, 'GitHub.copilot-chat'),
      backupRoot,
      path.join('workspaceStorage', hash, 'GitHub.copilot-chat')
    );
  }

  backupIfExists(
    path.join(globalDir, 'github.copilot-chat', 'session-store.db'),
    backupRoot,
    path.join('github.copilot-chat', 'session-store.db')
  );
  backupIfExists(
    path.join(globalDir, 'github.copilot-chat', 'session-store.db-wal'),
    backupRoot,
    path.join('github.copilot-chat', 'session-store.db-wal')
  );
  backupIfExists(
    path.join(globalDir, 'github.copilot-chat', 'session-store.db-shm'),
    backupRoot,
    path.join('github.copilot-chat', 'session-store.db-shm')
  );
  backupIfExists(path.join(globalDir, 'agent-host.db'), backupRoot, 'agent-host.db');
  backupIfExists(path.join(globalDir, 'agent-host.db-wal'), backupRoot, 'agent-host.db-wal');
  backupIfExists(path.join(globalDir, 'agent-host.db-shm'), backupRoot, 'agent-host.db-shm');
  return backupRoot;
}

export function restoreVscodeBackup(globalDir: string, backupRoot: string): void {
  const userDir = vscodeUserDir(globalDir);
  const workspaceBackup = path.join(backupRoot, 'workspaceStorage');
  if (fs.existsSync(workspaceBackup)) {
    for (const hash of fs.readdirSync(workspaceBackup)) {
      const fromDir = path.join(workspaceBackup, hash);
      const toDir = path.join(userDir, 'workspaceStorage', hash);
      fs.mkdirSync(toDir, { recursive: true });
      for (const name of ['state.vscdb', 'state.vscdb-wal', 'state.vscdb-shm', 'chatSessions', 'chatEditingSessions', 'GitHub.copilot-chat']) {
        const from = path.join(fromDir, name);
        const to = path.join(toDir, name);
        if (!fs.existsSync(from)) continue;
        removePath(to);
        copyPath(from, to);
      }
    }
  }

  const restoreFile = (relative: string) => {
    const from = path.join(backupRoot, relative);
    const to = path.join(globalDir, relative);
    if (!fs.existsSync(from)) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  };
  restoreFile(path.join('github.copilot-chat', 'session-store.db'));
  restoreFile(path.join('github.copilot-chat', 'session-store.db-wal'));
  restoreFile(path.join('github.copilot-chat', 'session-store.db-shm'));
  restoreFile('agent-host.db');
  restoreFile('agent-host.db-wal');
  restoreFile('agent-host.db-shm');
}

export function removeVscodeBackup(backupRoot: string): void {
  removePath(backupRoot);
}

function vacuumIfPossible(db: SqlHandle): void {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('VACUUM;');
}

export function cleanVscodeChatHistory(globalDir: string, mode: CleanupMode, cutoffMs: number): VscodeCleanupStats {
  const userDir = vscodeUserDir(globalDir);
  const deletedIds = new Set<string>();
  let deletedSessions = 0;
  let deletedFiles = 0;
  let rewrittenIndexes = 0;

  for (const workspaceDir of listWorkspaceDirs(userDir)) {
    const dbPath = path.join(workspaceDir, 'state.vscdb');
    let index: ChatIndex = { version: 1, entries: {} };
    let db: SqlHandle | undefined;
    if (fs.existsSync(dbPath)) {
      db = openDb(dbPath);
      index = readChatIndex(db);
    }

    try {
      const expired = expiredSessionIds(workspaceDir, index, mode, cutoffMs);
      for (const sessionId of expired) {
        deletedFiles += deleteSessionFiles(workspaceDir, sessionId);
        deletedIds.add(sessionId);
        deletedSessions += 1;
        if (index.entries) delete index.entries[sessionId];
      }
      if (db && expired.length > 0) {
        writeChatIndex(db, index);
        rewrittenIndexes += 1;
      }
    } finally {
      db?.close();
    }
  }

  const sessionStore = path.join(globalDir, 'github.copilot-chat', 'session-store.db');
  if (fs.existsSync(sessionStore)) {
    const db = openDb(sessionStore);
    try {
      pruneSessionStore(db, mode, cutoffMs, deletedIds);
      vacuumIfPossible(db);
    } finally {
      db.close();
    }
  }

  const agentHost = path.join(globalDir, 'agent-host.db');
  if (fs.existsSync(agentHost)) {
    const db = openDb(agentHost);
    try {
      pruneAgentHost(db, mode, cutoffMs, deletedIds);
      vacuumIfPossible(db);
    } finally {
      db.close();
    }
  }

  return { deletedSessions, deletedFiles, rewrittenIndexes };
}

export function vscodeChatBytesAfterClean(globalDir: string): number {
  return vscodeChatFootprintBytes(globalDir);
}
