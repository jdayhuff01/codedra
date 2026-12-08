// The Codedra panel (main editor tab): Welcome, Setup, Preflight, Progress and the code map.
import * as vscode from 'vscode';
import type { Screen } from '../shared/protocol';
import { broadcast, connectWebview, renderHtml, webviewOptions, type RequestHandler } from './webviews';

export interface ShowOptions {
  scanId?: string;
  routeId?: string;
  /** Open the map on one screen end to end (spec §4e step 11). */
  screenId?: string;
  /** Open the map on one database's schema (Database Schema plan). */
  databaseId?: string;
}

export class CodedraPanel {
  private static current: CodedraPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  static get isOpen(): boolean {
    return Boolean(CodedraPanel.current);
  }

  /** Opens the panel (or brings it to the front) on a screen. */
  static show(extensionUri: vscode.Uri, handle: RequestHandler, screen: Screen, options: ShowOptions = {}): void {
    if (CodedraPanel.current) {
      CodedraPanel.current.panel.reveal(CodedraPanel.current.panel.viewColumn ?? vscode.ViewColumn.One);
      broadcast('navigate', { screen, scanId: options.scanId });
      if (options.routeId) broadcast('map.focusRoute', { routeId: options.routeId });
      if (options.screenId) broadcast('map.focusScreen', { screenId: options.screenId });
      if (options.databaseId) broadcast('map.focusDatabase', { databaseId: options.databaseId });
      return;
    }
    const panel = vscode.window.createWebviewPanel('codedra', 'Codedra', vscode.ViewColumn.One, {
      ...webviewOptions(extensionUri),
      retainContextWhenHidden: true,
    });
    CodedraPanel.current = new CodedraPanel(panel, extensionUri, handle, screen, options);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    handle: RequestHandler,
    screen: Screen,
    options: ShowOptions,
  ) {
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'codedra.svg');
    panel.webview.html = renderHtml(panel.webview, extensionUri, {
      view: 'panel',
      screen,
      'scan-id': options.scanId,
      // The map's starting view: a route's flow, `screen:<id>` for one screen, `schema:<id>` for a database.
      'route-id': options.screenId ? `screen:${options.screenId}` : options.databaseId ? `schema:${options.databaseId}` : options.routeId,
    });
    this.disposables.push(connectWebview(panel.webview, handle));
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  private dispose(): void {
    CodedraPanel.current = undefined;
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}
