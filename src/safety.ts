import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileSize } from './bytes';

export interface BackupSet {
  db: string;
  wal?: string;
  shm?: string;
}

function copyIfExists(from: string, to: string): boolean {
  if (!fs.existsSync(from)) return false;
  fs.copyFileSync(from, to);
  return true;
}

export function createWalAwareBackupForDb(dbPath: string, stamp = Date.now()): BackupSet {
  const backupDb = `${dbPath}.safe-copy-${stamp}`;
  fs.copyFileSync(dbPath, backupDb);

  const backup: BackupSet = { db: backupDb };
  if (copyIfExists(`${dbPath}-wal`, `${backupDb}-wal`)) backup.wal = `${backupDb}-wal`;
  if (copyIfExists(`${dbPath}-shm`, `${backupDb}-shm`)) backup.shm = `${backupDb}-shm`;
  return backup;
}

export function restoreWalAwareBackupForDb(dbPath: string, backup: BackupSet): void {
  fs.copyFileSync(backup.db, dbPath);

  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  if (backup.wal && fs.existsSync(backup.wal)) fs.copyFileSync(backup.wal, walPath);
  else if (fs.existsSync(walPath)) fs.unlinkSync(walPath);

  if (backup.shm && fs.existsSync(backup.shm)) fs.copyFileSync(backup.shm, shmPath);
  else if (fs.existsSync(shmPath)) fs.unlinkSync(shmPath);
}

export function createWalAwareBackup(globalDir: string, stamp = Date.now()): BackupSet {
  return createWalAwareBackupForDb(path.join(globalDir, 'state.vscdb'), stamp);
}

export function restoreWalAwareBackup(globalDir: string, backup: BackupSet): void {
  restoreWalAwareBackupForDb(path.join(globalDir, 'state.vscdb'), backup);
}

export function removeBackup(backup: BackupSet): void {
  for (const filePath of [backup.db, backup.wal, backup.shm]) {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
}

export function backupBytes(backup: BackupSet): number {
  return fileSize(backup.db) + fileSize(backup.wal || '') + fileSize(backup.shm || '');
}

export function isPidAlive(pid: number): boolean {
  if (!pid || Number.isNaN(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForPidExit(pid: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (isPidAlive(pid)) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for the editor to exit.');
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
