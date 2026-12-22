import * as fs from 'node:fs';
import * as path from 'node:path';

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

export function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export function pathSize(targetPath: string): number {
  try {
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
  } catch {
    return 0;
  }

  let total = 0;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    total += pathSize(path.join(targetPath, entry.name));
  }
  return total;
}

export function getFreeBytes(targetPath: string): number {
  const stats = fs.statfsSync(targetPath);
  return Number(stats.bavail) * Number(stats.bsize);
}

export function dbFootprintBytes(globalDir: string): number {
  return (
    fileSize(`${globalDir}/state.vscdb`) +
    fileSize(`${globalDir}/state.vscdb-wal`) +
    fileSize(`${globalDir}/state.vscdb-shm`) +
    fileSize(`${globalDir}/state.vscdb.backup`)
  );
}

export function requiredCleanupBytes(globalDir: string): number {
  const dbBytes = fileSize(`${globalDir}/state.vscdb`) + fileSize(`${globalDir}/state.vscdb-wal`);
  const margin = 64 * 1024 * 1024;
  // Backup copy + VACUUM rewrite + small working margin.
  return dbBytes * 2 + margin;
}
