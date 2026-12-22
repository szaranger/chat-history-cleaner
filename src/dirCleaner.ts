import * as fs from 'node:fs';
import * as path from 'node:path';

const PROTECTED_NAMES = new Set([
  'workspace.json',
  'state.vscdb',
  'state.vscdb-wal',
  'state.vscdb-shm',
  'state.vscdb.backup',
]);

function isProtected(fileName: string): boolean {
  if (PROTECTED_NAMES.has(fileName)) return true;
  if (fileName.startsWith('state.vscdb')) return true;
  return false;
}

function isAllowlistedLog(fileName: string): boolean {
  return fileName.endsWith('.log');
}

export function pruneAllowlistedLogs(targetDir: string, cutoffMs: number): number {
  if (!fs.existsSync(targetDir)) return 0;
  let freed = 0;

  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    const fullPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      freed += pruneAllowlistedLogs(fullPath, cutoffMs);
      continue;
    }
    if (!entry.isFile() || isProtected(entry.name) || !isAllowlistedLog(entry.name)) continue;

    const stat = fs.statSync(fullPath);
    if (stat.mtimeMs < cutoffMs) {
      freed += stat.size;
      fs.unlinkSync(fullPath);
    }
  }

  return freed;
}
