declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

const vscode = acquireVsCodeApi();
const listeners = new Map<string, Set<(payload: unknown) => void>>();

window.addEventListener('message', (event: MessageEvent<{ type: string; payload: unknown }>) => {
  for (const listener of listeners.get(event.data.type) ?? []) listener(event.data.payload);
});

export function request(type: string, payload?: unknown) {
  vscode.postMessage({ type, payload });
}

export function legacy(command: string) {
  vscode.postMessage({ command });
}

export function onEvent(type: string, listener: (payload: unknown) => void) {
  const set = listeners.get(type) ?? new Set();
  set.add(listener);
  listeners.set(type, set);
  return () => set.delete(listener);
}
