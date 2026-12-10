// Screen 10: the Agent, a webview view in the Codedra sidebar (Phase 2 spec §8).
import * as vscode from 'vscode';
import { connectWebview, renderHtml, webviewOptions, type RequestHandler } from './webviews';

export class AgentViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'codedra.agent';

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly handle: RequestHandler,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = webviewOptions(this.extensionUri);
    view.webview.html = renderHtml(view.webview, this.extensionUri, { view: 'agent' });
    const connection = connectWebview(view.webview, this.handle);
    view.onDidDispose(() => connection.dispose());
  }
}
