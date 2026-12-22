export type CleanupMode = 'prune' | 'deep';

export interface SqlStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
}

export interface CleanupStats {
  expiredComposerIds: string[];
  deletedComposerRows: number;
  deletedBlobRows: number;
}

const COMPOSER_KEY_PREFIXES = [
  'composerData:',
  'composerConversationState:',
  'composerConvHeaders:',
  'bubbleId:',
  'checkpointId:',
  'codeBlockDiff:',
  'codeBlockPartialInlineDiffFates:',
  'messageRequestContext:',
  'inlineDiff:',
  'inlineDiffUndoRedo:',
];

const DEEP_KEY_PREFIXES = [
  ...COMPOSER_KEY_PREFIXES,
  'agentKv:',
  'cloudAgent:',
  'bcCachedDetails:',
  'inlineDiff',
];

const BLOB_HASH_RE = /\b[a-f0-9]{64}\b/gi;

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

function jsonTimestamp(raw: unknown): number {
  try {
    const parsed = JSON.parse(asString(raw)) as { lastUpdatedAt?: unknown; createdAt?: unknown };
    const lastUpdatedAt = Number(parsed.lastUpdatedAt);
    if (Number.isFinite(lastUpdatedAt) && lastUpdatedAt > 0) return lastUpdatedAt;
    const createdAt = Number(parsed.createdAt);
    if (Number.isFinite(createdAt) && createdAt > 0) return createdAt;
  } catch {
    // Keep unknown rows rather than guessing they are expired.
  }
  return 0;
}

export function getExpiredComposerIds(db: SqlDatabase, cutoffMs: number): string[] {
  const expired = new Set<string>();
  const seen = new Set<string>();

  if (tableExists(db, 'composerHeaders')) {
    const headers = db.prepare('SELECT composerId, lastUpdatedAt, createdAt FROM composerHeaders').all() as Array<{
      composerId: string;
      lastUpdatedAt: number | null;
      createdAt: number | null;
    }>;
    for (const header of headers) {
      seen.add(header.composerId);
      const ts = Number(header.lastUpdatedAt) || Number(header.createdAt) || 0;
      if (ts > 0 && ts < cutoffMs) expired.add(header.composerId);
    }
  }

  const composerRows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all() as Array<{
    key: string;
    value: unknown;
  }>;
  for (const row of composerRows) {
    const id = row.key.slice('composerData:'.length);
    if (!id || seen.has(id)) continue;
    const ts = jsonTimestamp(row.value);
    if (ts > 0 && ts < cutoffMs) expired.add(id);
  }

  return [...expired];
}

function deleteComposerFamily(db: SqlDatabase, composerId: string): number {
  let deleted = 0;
  const exact = db.prepare('DELETE FROM cursorDiskKV WHERE key = ?');
  const prefixed = db.prepare('DELETE FROM cursorDiskKV WHERE key LIKE ?');

  deleted += Number((exact.run(`composerData:${composerId}`) as { changes?: number }).changes || 0);
  deleted += Number((exact.run(`composerConversationState:${composerId}`) as { changes?: number }).changes || 0);

  for (const prefix of COMPOSER_KEY_PREFIXES) {
    if (prefix === 'composerData:' || prefix === 'composerConversationState:') continue;
    deleted += Number((prefixed.run(`${prefix}${composerId}%`) as { changes?: number }).changes || 0);
  }

  if (tableExists(db, 'composerHeaders')) {
    deleted += Number(
      (db.prepare('DELETE FROM composerHeaders WHERE composerId = ?').run(composerId) as { changes?: number }).changes || 0
    );
  }

  return deleted;
}

function collectReferencedBlobHashes(db: SqlDatabase): Set<string> {
  const referenced = new Set<string>();
  const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key NOT LIKE 'agentKv:blob:%'").all() as Array<{
    key: string;
    value: unknown;
  }>;

  for (const row of rows) {
    const haystack = `${row.key}\n${asString(row.value)}`;
    for (const match of haystack.matchAll(BLOB_HASH_RE)) {
      referenced.add(match[0].toLowerCase());
    }
  }

  if (tableExists(db, 'composerHeaders')) {
    const headers = db.prepare('SELECT value FROM composerHeaders').all() as Array<{ value: unknown }>;
    for (const header of headers) {
      for (const match of asString(header.value).matchAll(BLOB_HASH_RE)) {
        referenced.add(match[0].toLowerCase());
      }
    }
  }

  return referenced;
}

export function gcOrphanAgentBlobs(db: SqlDatabase): number {
  const referenced = collectReferencedBlobHashes(db);
  const blobs = db.prepare("SELECT key FROM cursorDiskKV WHERE key LIKE 'agentKv:blob:%'").all() as Array<{ key: string }>;
  const del = db.prepare('DELETE FROM cursorDiskKV WHERE key = ?');
  let deleted = 0;

  for (const blob of blobs) {
    const hash = blob.key.slice('agentKv:blob:'.length).toLowerCase();
    if (!referenced.has(hash)) {
      del.run(blob.key);
      deleted += 1;
    }
  }

  return deleted;
}

function deleteDeepFamilies(db: SqlDatabase): number {
  let deleted = 0;
  const like = db.prepare('DELETE FROM cursorDiskKV WHERE key LIKE ?');
  for (const prefix of DEEP_KEY_PREFIXES) {
    deleted += Number((like.run(`${prefix}%`) as { changes?: number }).changes || 0);
  }
  if (tableExists(db, 'composerHeaders')) {
    deleted += Number((db.prepare('DELETE FROM composerHeaders').run() as { changes?: number }).changes || 0);
  }
  if (tableExists(db, 'remoteAgentHeaders')) {
    deleted += Number((db.prepare('DELETE FROM remoteAgentHeaders').run() as { changes?: number }).changes || 0);
  }
  return deleted;
}

export function cleanDatabase(db: SqlDatabase, mode: CleanupMode, cutoffMs: number): CleanupStats {
  db.exec('BEGIN IMMEDIATE;');
  try {
    let expiredComposerIds: string[] = [];
    let deletedComposerRows = 0;

    if (mode === 'deep') {
      deletedComposerRows = deleteDeepFamilies(db);
    } else {
      expiredComposerIds = getExpiredComposerIds(db, cutoffMs);
      for (const id of expiredComposerIds) {
        deletedComposerRows += deleteComposerFamily(db, id);
      }
    }

    const deletedBlobRows = mode === 'deep' ? 0 : gcOrphanAgentBlobs(db);
    db.exec('COMMIT;');
    return { expiredComposerIds, deletedComposerRows, deletedBlobRows };
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback failures after a hard SQLite error.
    }
    throw err;
  }
}

export function checkpointAndVacuum(db: SqlDatabase): void {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('VACUUM;');
}

export function integrityOk(db: SqlDatabase): boolean {
  const row = db.prepare('PRAGMA integrity_check;').get() as Record<string, unknown> | string | undefined;
  const value = typeof row === 'string' ? row : row ? String(Object.values(row)[0] ?? '') : '';
  return value.toLowerCase() === 'ok';
}
