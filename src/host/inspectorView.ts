// Screen 6: the Inspector, a webview view in the FlowMap sidebar. Shows whatever is selected.
import * as vscode from 'vscode';
import { connectWebview, renderHtml, webviewOptions, type RequestHandler } from './webviews';

export class InspectorViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'flowmap.inspector';
  private view: vscode.WebviewView | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly handle: RequestHandler,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = webviewOptions(this.extensionUri);
    view.webview.html = renderHtml(view.webview, this.extensionUri, { view: 'inspector' });
    const connection = connectWebview(view.webview, this.handle);
    view.onDidDispose(() => {
      connection.dispose();
      this.view = undefined;
    });
  }

  /** Brings the Inspector into view without taking focus from the map. */
  reveal(): void {
    if (this.view) this.view.show(true);
    else void vscode.commands.executeCommand(`${InspectorViewProvider.viewId}.focus`);
  }
}
