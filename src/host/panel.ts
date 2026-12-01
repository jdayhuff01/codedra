// The FlowMap panel (main editor tab): Welcome, Setup, Preflight, Progress and the code map.
import * as vscode from 'vscode';
import type { Screen } from '../shared/protocol';
import { broadcast, connectWebview, renderHtml, webviewOptions, type RequestHandler } from './webviews';

export interface ShowOptions {
  scanId?: string;
  routeId?: string;
}

export class FlowMapPanel {
  private static current: FlowMapPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  static get isOpen(): boolean {
    return Boolean(FlowMapPanel.current);
  }

  /** Opens the panel (or brings it to the front) on a screen. */
  static show(extensionUri: vscode.Uri, handle: RequestHandler, screen: Screen, options: ShowOptions = {}): void {
    if (FlowMapPanel.current) {
      FlowMapPanel.current.panel.reveal(FlowMapPanel.current.panel.viewColumn ?? vscode.ViewColumn.One);
      broadcast('navigate', { screen, scanId: options.scanId });
      if (options.routeId) broadcast('map.focusRoute', { routeId: options.routeId });
      return;
    }
    const panel = vscode.window.createWebviewPanel('flowmap', 'FlowMap', vscode.ViewColumn.One, {
      ...webviewOptions(extensionUri),
      retainContextWhenHidden: true,
    });
    FlowMapPanel.current = new FlowMapPanel(panel, extensionUri, handle, screen, options);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    handle: RequestHandler,
    screen: Screen,
    options: ShowOptions,
  ) {
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'flowmap.svg');
    panel.webview.html = renderHtml(panel.webview, extensionUri, {
      view: 'panel',
      screen,
      'scan-id': options.scanId,
      'route-id': options.routeId,
    });
    this.disposables.push(connectWebview(panel.webview, handle));
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  private dispose(): void {
    FlowMapPanel.current = undefined;
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}
