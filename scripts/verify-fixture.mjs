import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { cleanDatabase, checkpointAndVacuum, integrityOk } = require(path.join(root, 'out', 'dbCleaner.js'));
const { pruneAllowlistedLogs } = require(path.join(root, 'out', 'dirCleaner.js'));
const { cleanVscodeChatHistory } = require(path.join(root, 'out', 'vscodeChatCleaner.js'));
const { vscodeChatFootprintBytes } = require(path.join(root, 'out', 'vscodeChatSize.js'));
const { detectHost } = require(path.join(root, 'out', 'host.js'));

const KEEP_HASH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DROP_HASH = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ORPHAN_HASH = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function createFixture(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE, value BLOB);
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY,
      workspaceId TEXT,
      createdAt INTEGER,
      lastUpdatedAt INTEGER,
      isArchived INTEGER,
      isSubagent INTEGER,
      recency INTEGER,
      checkpointAt INTEGER,
      value TEXT
    );
    CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB);
    CREATE TABLE remoteAgentHeaders (sessionId TEXT PRIMARY KEY, hostKey TEXT, updatedAtMs INTEGER, value TEXT);
  `);

  const now = Date.now();
  const old = now - 30 * 24 * 60 * 60 * 1000;
  const recent = now - 1 * 24 * 60 * 60 * 1000;

  const insertKv = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');
  const insertHeader = db.prepare(
    'INSERT INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, checkpointAt, value) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)'
  );

  insertHeader.run('keep-chat', 'ws', old, recent, recent, recent, JSON.stringify({ composerId: 'keep-chat' }));
  insertHeader.run('drop-chat', 'ws', old, old, old, old, JSON.stringify({ composerId: 'drop-chat' }));

  insertKv.run('composerData:keep-chat', JSON.stringify({ composerId: 'keep-chat', createdAt: old, blob: KEEP_HASH }));
  insertKv.run('composerData:drop-chat', JSON.stringify({ composerId: 'drop-chat', createdAt: old, blob: DROP_HASH }));
  insertKv.run('composerData:headerless-old', JSON.stringify({ composerId: 'headerless-old', createdAt: old }));
  insertKv.run('bubbleId:keep-chat:1', JSON.stringify({ text: 'keep', blob: KEEP_HASH }));
  insertKv.run('bubbleId:drop-chat:1', JSON.stringify({ text: 'drop', blob: DROP_HASH }));
  insertKv.run('checkpointId:drop-chat:1', 'checkpoint');
  insertKv.run('codeBlockDiff:drop-chat:1', 'diff');
  insertKv.run('messageRequestContext:drop-chat:1', 'ctx');
  insertKv.run('composerConvHeaders:drop-chat:000001', 'headers');
  insertKv.run(`agentKv:blob:${KEEP_HASH}`, 'keep-blob');
  insertKv.run(`agentKv:blob:${DROP_HASH}`, 'drop-blob');
  insertKv.run(`agentKv:blob:${ORPHAN_HASH}`, 'orphan-blob');
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('workbench.theme', 'dark');
  db.close();
}

function keys(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const kv = db.prepare('SELECT key FROM cursorDiskKV ORDER BY key').all().map((row) => row.key);
  const headers = db.prepare('SELECT composerId FROM composerHeaders ORDER BY composerId').all().map((row) => row.composerId);
  const settings = db.prepare('SELECT key FROM ItemTable').all().map((row) => row.key);
  db.close();
  return { kv, headers, settings };
}

function runClean(dbPath, mode, cutoffMs) {
  const db = new DatabaseSync(dbPath);
  cleanDatabase(db, mode, cutoffMs);
  checkpointAndVacuum(db);
  assert(integrityOk(db), `${mode} integrity_check failed`);
  db.close();
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-cache-cleaner-'));
const pruneDb = path.join(tmp, 'prune.vscdb');
const deepDb = path.join(tmp, 'deep.vscdb');
createFixture(pruneDb);
createFixture(deepDb);

const cutoffMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
runClean(pruneDb, 'prune', cutoffMs);
const pruned = keys(pruneDb);

assert(pruned.headers.includes('keep-chat'), 'recent header should remain');
assert(!pruned.headers.includes('drop-chat'), 'expired header should be deleted');
assert(pruned.kv.includes('composerData:keep-chat'), 'recent composerData should remain');
assert(!pruned.kv.includes('composerData:drop-chat'), 'expired composerData should be deleted');
assert(!pruned.kv.includes('composerData:headerless-old'), 'headerless expired composerData should be deleted');
assert(!pruned.kv.includes('bubbleId:drop-chat:1'), 'expired bubble should be deleted');
assert(!pruned.kv.includes('codeBlockDiff:drop-chat:1'), 'expired diff should be deleted');
assert(pruned.kv.includes(`agentKv:blob:${KEEP_HASH}`), 'referenced blob should remain');
assert(!pruned.kv.includes(`agentKv:blob:${DROP_HASH}`), 'blob only used by expired chat should be deleted');
assert(!pruned.kv.includes(`agentKv:blob:${ORPHAN_HASH}`), 'unreferenced blob should be deleted');
assert(pruned.settings.includes('workbench.theme'), 'ItemTable settings should remain after prune');

runClean(deepDb, 'deep', cutoffMs);
const deep = keys(deepDb);
assert(deep.headers.length === 0, 'deep clean should wipe composerHeaders');
assert(!deep.kv.some((key) => key.startsWith('composerData:') || key.startsWith('agentKv:') || key.startsWith('bubbleId:')), 'deep clean should wipe chat/agent keys');
assert(deep.settings.includes('workbench.theme'), 'ItemTable settings should remain after deep clean');

const logRoot = path.join(tmp, 'workspaceStorage', 'abc');
fs.mkdirSync(logRoot, { recursive: true });
const oldLog = path.join(logRoot, 'old.log');
const dbFile = path.join(logRoot, 'state.vscdb');
const workspaceJson = path.join(logRoot, 'workspace.json');
fs.writeFileSync(oldLog, 'log');
fs.writeFileSync(dbFile, 'db');
fs.writeFileSync(workspaceJson, '{}');
const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
fs.utimesSync(oldLog, past, past);
fs.utimesSync(dbFile, past, past);
fs.utimesSync(workspaceJson, past, past);
const freed = pruneAllowlistedLogs(path.join(tmp, 'workspaceStorage'), cutoffMs);
assert(freed > 0, 'expired log should be deleted');
assert(!fs.existsSync(oldLog), 'expired log file should be gone');
assert(fs.existsSync(dbFile), 'workspace state.vscdb must be preserved');
assert(fs.existsSync(workspaceJson), 'workspace.json must be preserved');

assert(detectHost('Cursor') === 'cursor', 'Cursor app name should use the Cursor cleaner');
assert(detectHost('Visual Studio Code') === 'vscode', 'VS Code app name should use the VS Code cleaner');

const vscodeRoot = path.join(tmp, 'vscode-user');
const vscodeGlobal = path.join(vscodeRoot, 'globalStorage');
const keepWorkspace = path.join(vscodeRoot, 'workspaceStorage', 'keepws');
const dropWorkspace = path.join(vscodeRoot, 'workspaceStorage', 'dropws');
fs.mkdirSync(path.join(keepWorkspace, 'chatSessions'), { recursive: true });
fs.mkdirSync(path.join(dropWorkspace, 'chatSessions'), { recursive: true });
fs.mkdirSync(path.join(dropWorkspace, 'chatEditingSessions', 'drop-session', 'contents'), { recursive: true });
fs.mkdirSync(path.join(dropWorkspace, 'GitHub.copilot-chat', 'transcripts'), { recursive: true });
fs.mkdirSync(vscodeGlobal, { recursive: true });

const keepSession = path.join(keepWorkspace, 'chatSessions', 'keep-session.jsonl');
const dropSession = path.join(dropWorkspace, 'chatSessions', 'drop-session.jsonl');
const pendingSession = path.join(dropWorkspace, 'chatSessions', 'pending-session.jsonl');
fs.writeFileSync(keepSession, '{"kind":0}\n');
fs.writeFileSync(dropSession, '{"kind":0}\n');
fs.writeFileSync(pendingSession, '{"kind":0}\n');
fs.writeFileSync(path.join(dropWorkspace, 'chatEditingSessions', 'drop-session', 'contents', 'snap'), 'edit');
fs.writeFileSync(path.join(dropWorkspace, 'GitHub.copilot-chat', 'transcripts', 'drop-session.jsonl'), '{"kind":0}\n');
fs.writeFileSync(path.join(dropWorkspace, 'workspace.json'), '{"folder":"file:///tmp/demo"}');

function writeWorkspaceIndex(workspaceDir, entries) {
  const db = new DatabaseSync(path.join(workspaceDir, 'state.vscdb'));
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)');
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
    'chat.ChatSessionStore.index',
    JSON.stringify({ version: 1, entries })
  );
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('workbench.theme', 'dark');
  db.close();
}

const old = Date.now() - 30 * 24 * 60 * 60 * 1000;
const recent = Date.now() - 1 * 24 * 60 * 60 * 1000;
writeWorkspaceIndex(keepWorkspace, {
  'keep-session': { sessionId: 'keep-session', lastMessageDate: recent, hasPendingEdits: false },
});
writeWorkspaceIndex(dropWorkspace, {
  'drop-session': { sessionId: 'drop-session', lastMessageDate: old, hasPendingEdits: false },
  'pending-session': { sessionId: 'pending-session', lastMessageDate: old, hasPendingEdits: true },
});

const sessionStoreDir = path.join(vscodeGlobal, 'github.copilot-chat');
fs.mkdirSync(sessionStoreDir, { recursive: true });
const sessionStore = path.join(sessionStoreDir, 'session-store.db');
const storeDb = new DatabaseSync(sessionStore);
storeDb.exec(`
  CREATE TABLE sessions (id TEXT PRIMARY KEY, updated_at TEXT, created_at TEXT);
  CREATE TABLE turns (id INTEGER PRIMARY KEY, session_id TEXT, user_message TEXT);
  CREATE VIRTUAL TABLE search_index USING fts5(content, session_id UNINDEXED, source_type UNINDEXED, source_id UNINDEXED);
`);
storeDb.prepare('INSERT INTO sessions (id, updated_at, created_at) VALUES (?, ?, ?)').run(
  'drop-session',
  new Date(old).toISOString(),
  new Date(old).toISOString()
);
storeDb.prepare('INSERT INTO turns (session_id, user_message) VALUES (?, ?)').run('drop-session', 'old chat');
storeDb.prepare('INSERT INTO search_index (content, session_id, source_type, source_id) VALUES (?, ?, ?, ?)').run(
  'old chat',
  'drop-session',
  'turn',
  '1'
);
storeDb.close();

assert(vscodeChatFootprintBytes(vscodeGlobal) > 0, 'VS Code chat footprint should include session files');
cleanVscodeChatHistory(vscodeGlobal, 'prune', cutoffMs);

assert(fs.existsSync(keepSession), 'recent VS Code chat should remain');
assert(!fs.existsSync(dropSession), 'expired VS Code chat should be deleted');
assert(fs.existsSync(pendingSession), 'pending-edit VS Code chat should remain during prune');
assert(!fs.existsSync(path.join(dropWorkspace, 'chatEditingSessions', 'drop-session')), 'expired edit snapshots should be deleted');
assert(
  !fs.existsSync(path.join(dropWorkspace, 'GitHub.copilot-chat', 'transcripts', 'drop-session.jsonl')),
  'expired Copilot transcript should be deleted'
);
assert(fs.existsSync(path.join(dropWorkspace, 'workspace.json')), 'workspace.json must be preserved');

const dropDb = new DatabaseSync(path.join(dropWorkspace, 'state.vscdb'), { readOnly: true });
const dropIndex = JSON.parse(dropDb.prepare('SELECT value FROM ItemTable WHERE key = ?').get('chat.ChatSessionStore.index').value);
const dropSettings = dropDb.prepare('SELECT key FROM ItemTable').all().map((row) => row.key);
dropDb.close();
assert(!dropIndex.entries['drop-session'], 'expired session should be removed from the chat index');
assert(dropIndex.entries['pending-session'], 'pending session should stay in the chat index during prune');
assert(dropSettings.includes('workbench.theme'), 'workspace settings should remain after VS Code prune');

const storeAfter = new DatabaseSync(sessionStore, { readOnly: true });
assert(storeAfter.prepare('SELECT count(*) AS n FROM sessions').get().n === 0, 'expired Copilot session-store rows should be deleted');
storeAfter.close();

cleanVscodeChatHistory(vscodeGlobal, 'deep', cutoffMs);
assert(!fs.existsSync(keepSession), 'deep clean should remove remaining VS Code chats');
assert(!fs.existsSync(pendingSession), 'deep clean should remove pending-edit chats');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('Fixture verification passed.');
