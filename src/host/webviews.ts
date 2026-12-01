// Shared plumbing for FlowMap's webviews (the main panel and the Inspector sidebar view):
// the HTML shell, request handling, and broadcasting events to every open webview.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { EventEnvelope, EventMap, EventType, RequestEnvelope, ResponseEnvelope } from '../shared/protocol';

export type RequestHandler = (request: RequestEnvelope) => Promise<unknown>;

const connected = new Set<vscode.Webview>();

/** Answers the webview's requests with `handle`, and adds it to the broadcast list until disposed. */
export function connectWebview(webview: vscode.Webview, handle: RequestHandler): vscode.Disposable {
  connected.add(webview);
  const listener = webview.onDidReceiveMessage(async (message: RequestEnvelope) => {
    if (message?.kind !== 'request') return;
    let response: ResponseEnvelope;
    try {
      const data = await handle(message);
      response = { kind: 'response', id: message.id, ok: true, data: data ?? null };
    } catch (err) {
      response = { kind: 'response', id: message.id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    void webview.postMessage(response);
  });
  return new vscode.Disposable(() => {
    connected.delete(webview);
    listener.dispose();
  });
}

/** Sends an event to every open FlowMap webview. */
export function broadcast<T extends EventType>(type: T, payload: EventMap[T]): void {
  const message: EventEnvelope = { kind: 'event', type, payload } as EventEnvelope;
  for (const webview of connected) void webview.postMessage(message);
}

/**
 * The HTML shell. `data` becomes data-* attributes on #root: the React app reads them to decide
 * what to show first (`view`, `screen`, `scan-id`, `route-id`).
 */
export function renderHtml(webview: vscode.Webview, extensionUri: vscode.Uri, data: Record<string, string | null | undefined>): string {
  const nonce = randomBytes(16).toString('base64');
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview.css'));
  const csp = [
    "default-src 'none'",
    // React Flow positions nodes and edges with inline styles.
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  const attrs = Object.entries(data)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => ` data-${k}="${escapeAttr(String(v))}"`)
    .join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${style}">
  <title>FlowMap</title>
</head>
<body>
  <div id="root"${attrs}></div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

export function webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
  return { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist')] };
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}
