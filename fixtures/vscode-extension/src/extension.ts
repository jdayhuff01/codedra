import { EventEmitter } from 'node:events';
import * as vscode from 'vscode';
import { handle } from './handlers';
import { handleLegacy } from './legacy';
import { listItems } from './store';

const changes = new EventEmitter();

export function activate(context: vscode.ExtensionContext) {
  const panel = vscode.window.createWebviewPanel('demo', 'Demo', vscode.ViewColumn.One, {});
  panel.webview.onDidReceiveMessage(async (msg) => {
    const result = msg.command ? handleLegacy(msg) : await handle(msg);
    void panel.webview.postMessage({ type: 'items.changed', payload: result });
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('demo.refresh', () => refresh(panel)),
    vscode.commands.registerCommand('demo.reveal', () => listItems()),
  );
  // Look-alikes: none of these are messages or entry points.
  process.on('exit', () => changes.emit('change'));
  changes.on('change', () => undefined);
  void vscode.commands.executeCommand('workbench.action.reloadWindow');
}

function refresh(panel: vscode.WebviewPanel) {
  void panel.webview.postMessage({ type: 'items.changed', payload: listItems() });
}
