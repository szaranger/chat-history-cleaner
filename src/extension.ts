import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { dbFootprintBytes, formatBytes, getFreeBytes, requiredCleanupBytes } from './bytes';
import { defaultWarningThresholdGB, detectHost, editorLabel, type EditorHost } from './host';
import { requiredVscodeCleanupBytes, vscodeChatFootprintBytes } from './vscodeChatSize';

const host: EditorHost = detectHost(vscode.env.appName);
const editorName = editorLabel(host);

let statusBarItem: vscode.StatusBarItem;
let hasWarnedThisSession = false;
let refreshTimer: NodeJS.Timeout | undefined;

interface CleanupReceipt {
  freedBytes: number;
  afterBytes: number;
  mode: 'prune' | 'deep';
  timestamp: number;
}

function getGlobalStoragePath(context: vscode.ExtensionContext): string {
  return path.dirname(context.globalStorageUri.fsPath);
}

function getStorageTotalBytes(context: vscode.ExtensionContext): number {
  const globalDir = getGlobalStoragePath(context);
  return host === 'vscode' ? vscodeChatFootprintBytes(globalDir) : dbFootprintBytes(globalDir);
}

function getWarningThresholdGB(): number {
  const config = vscode.workspace.getConfiguration('chatHistoryCleaner');
  const inspected = config.inspect<number>('warningThresholdGB');
  const explicit = inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
  if (typeof explicit === 'number') return explicit;
  return defaultWarningThresholdGB(host);
}

function statusBarLabel(totalBytes: number): string {
  return host === 'vscode'
    ? `$(database) VS Code Chat: ${formatBytes(totalBytes)}`
    : `$(database) Cursor DB: ${formatBytes(totalBytes)}`;
}

function checkLastCleanupReceipt(context: vscode.ExtensionContext) {
  const globalDir = getGlobalStoragePath(context);
  const receiptPath = path.join(globalDir, 'chat-history-cleaner-receipt.json');
  const errorPath = path.join(globalDir, 'chat-history-cleaner-error.log');

  if (fs.existsSync(errorPath)) {
    const details = fs.readFileSync(errorPath, 'utf8').split('\n')[0];
    vscode.window.showErrorMessage(`Chat History Cleaner failed: ${details}`);
  }

  if (!fs.existsSync(receiptPath)) return;

  try {
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as CleanupReceipt;
    fs.unlinkSync(receiptPath);
    vscode.window.showInformationMessage(
      `Chat History Cleaner reclaimed ${formatBytes(receipt.freedBytes)} (${host === 'vscode' ? 'chat history' : 'DB'} is now ${formatBytes(receipt.afterBytes)}).`
    );
  } catch {
    // Ignore malformed receipt
  }
}

async function showActionsMenu(context: vscode.ExtensionContext) {
  const config = vscode.workspace.getConfiguration('chatHistoryCleaner');
  const days = config.get<number>('retentionDays', 7);
  const autoRelaunch = config.get<boolean>('autoRelaunch', true);
  const suffix = autoRelaunch ? ' & Relaunch' : '';
  const totalBytes = getStorageTotalBytes(context);

  const selected = await vscode.window.showQuickPick(
    [
      {
        label: `$(history) Prune Old History & Quit${suffix} (Keep last ${days} days)`,
        description: 'Recommended',
        detail:
          host === 'vscode'
            ? 'Deletes expired chat sessions, Copilot transcripts, and related edit snapshots.'
            : 'Deletes expired chats and unreferenced agent blobs, then vacuums state.vscdb.',
        action: 'prune' as const,
      },
      {
        label: `$(trash) Deep Clean All AI History & Quit${suffix}`,
        description: 'Maximum space',
        detail:
          host === 'vscode'
            ? 'Wipes chat sessions, Copilot transcripts, and session databases while keeping settings and extensions.'
            : 'Wipes Composer/Agent history, blobs, and diffs while keeping settings, keybindings, and extensions.',
        action: 'deep' as const,
      },
      {
        label: '$(refresh) Refresh Storage Size',
        description: `Current: ${formatBytes(totalBytes)}`,
        action: 'refresh' as const,
      },
      {
        label: '$(gear) Extension Settings',
        description: 'Configure retention days, auto-relaunch & warning threshold',
        action: 'settings' as const,
      },
    ],
    {
      placeHolder: `${host === 'vscode' ? 'VS Code Chat' : 'Cursor DB'} Size: ${formatBytes(totalBytes)} · Free disk: ${formatBytes(getFreeBytes(getGlobalStoragePath(context)))} — Choose an action`,
    }
  );

  if (!selected) return;
  if (selected.action === 'prune') await triggerCleanup(context, 'prune');
  if (selected.action === 'deep') await triggerCleanup(context, 'deep');
  if (selected.action === 'refresh') await checkThresholdAndUpdateUI(context, false);
  if (selected.action === 'settings') {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'chatHistoryCleaner');
  }
}

async function checkThresholdAndUpdateUI(context: vscode.ExtensionContext, showToast = false) {
  const totalBytes = getStorageTotalBytes(context);
  const thresholdGB = getWarningThresholdGB();
  const thresholdBytes = thresholdGB * 1024 ** 3;

  const isOverThreshold = thresholdGB > 0 && totalBytes >= thresholdBytes;

  statusBarItem.text = statusBarLabel(totalBytes);
  statusBarItem.tooltip = isOverThreshold
    ? `Warning: Exceeds ${thresholdGB} GB threshold. Click for cleanup options.`
    : host === 'vscode'
      ? 'Includes chat sessions, Copilot transcripts, and session databases. Click for Chat History Cleaner options'
      : 'Includes state.vscdb, WAL, SHM, and backup. Click for Chat History Cleaner options';
  statusBarItem.backgroundColor = isOverThreshold
    ? new vscode.ThemeColor('statusBarItem.warningBackground')
    : undefined;

  if (showToast && isOverThreshold && !hasWarnedThisSession) {
    hasWarnedThisSession = true;
    const action = await vscode.window.showWarningMessage(
      `${editorName} chat storage has grown to ${formatBytes(totalBytes)} (threshold: ${thresholdGB} GB).`,
      'Prune Old Chats & Quit',
      'Deep Clean & Quit'
    );

    if (action === 'Prune Old Chats & Quit') {
      await triggerCleanup(context, 'prune');
    } else if (action === 'Deep Clean & Quit') {
      await triggerCleanup(context, 'deep');
    }
  }
}

function commandExists(command: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [command], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function spawnInTerminal(execPath: string, workerArgs: string[], env: NodeJS.ProcessEnv) {
  const platform = os.platform();
  const quote = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
  const cmdLine = `${quote(execPath)} ${workerArgs.map(quote).join(' ')}`;

  if (platform === 'darwin') {
    const tmpScript = path.join(os.tmpdir(), `cursor-cleaner-${Date.now()}.command`);
    const scriptBody = [
      '#!/bin/bash',
      'export ELECTRON_RUN_AS_NODE=1',
      'TTY_NAME=$(tty)',
      cmdLine,
      'status=$?',
      `rm -f ${quote(tmpScript)}`,
      'osascript -e "tell application \\"Terminal\\" to close (every window whose tty of tabs contains \\"$TTY_NAME\\")" >/dev/null 2>&1 &',
      'exit $status',
    ].join('\n');
    fs.writeFileSync(tmpScript, scriptBody, { mode: 0o755 });
    const child = spawn('open', ['-a', 'Terminal', tmpScript], { detached: true, stdio: 'ignore' });
    child.unref();
    return;
  }

  if (platform === 'win32') {
    const tmpScript = path.join(os.tmpdir(), `cursor-cleaner-${Date.now()}.cmd`);
    const scriptBody = [
      '@echo off',
      'set ELECTRON_RUN_AS_NODE=1',
      `${quote(execPath)} ${workerArgs.map(quote).join(' ')}`,
      `del "${tmpScript}"`,
    ].join('\r\n');
    fs.writeFileSync(tmpScript, scriptBody);
    const child = spawn('cmd.exe', ['/c', 'start', 'Chat History Cleaner', 'cmd.exe', '/c', tmpScript], {
      detached: true,
      stdio: 'ignore',
      env,
    });
    child.unref();
    return;
  }

  const terminals: Array<{ cmd: string; args: string[] }> = [
    { cmd: 'x-terminal-emulator', args: ['-e', 'sh', '-c', cmdLine] },
    { cmd: 'gnome-terminal', args: ['--', 'sh', '-c', cmdLine] },
    { cmd: 'konsole', args: ['-e', 'sh', '-c', cmdLine] },
    { cmd: 'xfce4-terminal', args: ['-e', `sh -c ${quote(cmdLine)}`] },
  ];
  for (const term of terminals) {
    if (!commandExists(term.cmd)) continue;
    const child = spawn(term.cmd, term.args, { detached: true, stdio: 'ignore', env });
    child.unref();
    return;
  }
  const fallback = spawn(execPath, workerArgs, { detached: true, stdio: 'ignore', env });
  fallback.unref();
}

async function triggerCleanup(context: vscode.ExtensionContext, mode: 'prune' | 'deep') {
  const config = vscode.workspace.getConfiguration('chatHistoryCleaner');
  const days = config.get<number>('retentionDays', 7);
  const cleanExternal = config.get<boolean>('cleanExternalDirs', false);
  const autoRelaunch = config.get<boolean>('autoRelaunch', true);
  const showTerminal = config.get<boolean>('showProgressTerminal', true);
  const globalDir = getGlobalStoragePath(context);

  const needed = host === 'vscode' ? requiredVscodeCleanupBytes(globalDir) : requiredCleanupBytes(globalDir);
  const free = getFreeBytes(globalDir);
  if (free < needed) {
    await vscode.window.showErrorMessage(
      `Chat History Cleaner needs about ${formatBytes(needed)} free for backup and VACUUM, but only ${formatBytes(free)} is available. Free disk space and try again.`
    );
    return;
  }

  const label = mode === 'prune' ? `prune chats older than ${days} days` : 'wipe all AI/Agent history';
  const actionText = autoRelaunch ? 'Quit, Clean & Relaunch' : 'Quit & Clean';
  const vacuumNote = host === 'vscode' ? '' : ' and vacuum state.vscdb';

  const choice = await vscode.window.showWarningMessage(
    `${editorName} will quit to safely ${label}${vacuumNote}${autoRelaunch ? ', then relaunch automatically' : ''}. Continue?`,
    { modal: true },
    actionText
  );

  if (choice !== actionText) return;

  const workerScript = path.join(context.extensionPath, 'out', 'worker.js');
  const workerArgs = [
    workerScript,
    `--pid=${process.ppid}`,
    `--global-dir=${globalDir}`,
    `--host=${host}`,
    `--app-name=${vscode.env.appName}`,
    `--mode=${mode}`,
    `--days=${days}`,
    cleanExternal ? '--all-dirs' : '',
    autoRelaunch ? `--relaunch-exec=${process.execPath}` : '',
  ].filter(Boolean);

  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };

  if (showTerminal) {
    spawnInTerminal(process.execPath, workerArgs, env);
  } else {
    const child = spawn(process.execPath, workerArgs, { detached: true, stdio: 'ignore', env });
    child.unref();
  }

  await vscode.commands.executeCommand('workbench.action.quit');
}

async function showStartupNotice(context: vscode.ExtensionContext) {
  const noticeKey = 'chatHistoryCleaner.startupNoticeShown';
  if (context.globalState.get<boolean>(noticeKey)) return;

  const totalBytes = getStorageTotalBytes(context);
  const thresholdGB = getWarningThresholdGB();
  if (thresholdGB > 0 && totalBytes >= thresholdGB * 1024 ** 3) return;

  const action = await vscode.window.showInformationMessage(
    `Chat History Cleaner is running. ${host === 'vscode' ? 'VS Code chat' : 'Cursor DB'} is ${formatBytes(totalBytes)}. Use the Command Palette command "Chat History Cleaner: Open Actions Menu", or click the status bar item if it is visible.`,
    'Open Actions Menu'
  );
  await context.globalState.update(noticeKey, true);
  if (action === 'Open Actions Menu') await showActionsMenu(context);
}

export function activate(context: vscode.ExtensionContext) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'chatHistoryCleaner.showMenu';
  context.subscriptions.push(statusBarItem);

  checkLastCleanupReceipt(context);
  checkThresholdAndUpdateUI(context, true);
  statusBarItem.show();
  void showStartupNotice(context);

  refreshTimer = setInterval(() => {
    void checkThresholdAndUpdateUI(context, false);
  }, 60_000);
  context.subscriptions.push({
    dispose: () => {
      if (refreshTimer) clearInterval(refreshTimer);
    },
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('chatHistoryCleaner.showMenu', () => showActionsMenu(context)),
    vscode.commands.registerCommand('chatHistoryCleaner.checkSize', () => checkThresholdAndUpdateUI(context, true)),
    vscode.commands.registerCommand('chatHistoryCleaner.pruneAndQuit', () => triggerCleanup(context, 'prune')),
    vscode.commands.registerCommand('chatHistoryCleaner.deepCleanAndQuit', () => triggerCleanup(context, 'deep'))
  );
}

export function deactivate() {
  if (refreshTimer) clearInterval(refreshTimer);
}
