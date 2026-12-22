import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileSize, pathSize } from './bytes';

const WORKSPACE_CHAT_DIRS = ['chatSessions', 'chatEditingSessions'] as const;
const COPILOT_CHAT_DIRS = ['transcripts', 'debug-logs', 'chat-session-resources'] as const;

export function vscodeUserDir(globalDir: string): string {
  return path.dirname(globalDir);
}

export function vscodeChatFootprintBytes(globalDir: string): number {
  const userDir = vscodeUserDir(globalDir);
  let total = 0;

  const workspaceRoot = path.join(userDir, 'workspaceStorage');
  if (fs.existsSync(workspaceRoot)) {
    for (const entry of fs.readdirSync(workspaceRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const workspaceDir = path.join(workspaceRoot, entry.name);
      for (const dirName of WORKSPACE_CHAT_DIRS) {
        total += pathSize(path.join(workspaceDir, dirName));
      }
      const copilotDir = path.join(workspaceDir, 'GitHub.copilot-chat');
      for (const dirName of COPILOT_CHAT_DIRS) {
        total += pathSize(path.join(copilotDir, dirName));
      }
    }
  }

  const sessionStore = path.join(globalDir, 'github.copilot-chat', 'session-store.db');
  total += fileSize(sessionStore) + fileSize(`${sessionStore}-wal`) + fileSize(`${sessionStore}-shm`);

  const agentHost = path.join(globalDir, 'agent-host.db');
  total += fileSize(agentHost) + fileSize(`${agentHost}-wal`) + fileSize(`${agentHost}-shm`);

  return total;
}

export function requiredVscodeCleanupBytes(globalDir: string): number {
  const margin = 64 * 1024 * 1024;
  return vscodeChatFootprintBytes(globalDir) * 2 + margin;
}
