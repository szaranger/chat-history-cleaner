export type EditorHost = 'cursor' | 'vscode';

export function detectHost(appName: string | undefined): EditorHost {
  return /cursor/i.test(appName || '') ? 'cursor' : 'vscode';
}

export function editorLabel(host: EditorHost): string {
  return host === 'cursor' ? 'Cursor' : 'VS Code';
}

export function defaultWarningThresholdGB(host: EditorHost): number {
  return host === 'vscode' ? 0.5 : 2;
}
