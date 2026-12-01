// Request/response and event client for talking to the extension host.
import type {
  EventMap,
  EventType,
  HostToWebviewMessage,
  RequestPayload,
  RequestResult,
  RequestType,
} from '../../src/shared/protocol';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

const vscode = acquireVsCodeApi();
const pending = new Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void }>();
const listeners = new Map<EventType, Set<(payload: never) => void>>();
let nextId = 0;

window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
  const message = event.data;
  if (message?.kind === 'response') {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.ok) entry.resolve(message.data);
    else entry.reject(new Error(message.error));
  } else if (message?.kind === 'event') {
    for (const listener of listeners.get(message.type) ?? []) listener(message.payload as never);
  }
});

export function request<T extends RequestType>(
  type: T,
  ...args: RequestPayload<T> extends void ? [] : [RequestPayload<T>]
): Promise<RequestResult<T>> {
  const id = String(++nextId);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: resolve as (data: unknown) => void, reject });
    vscode.postMessage({ kind: 'request', id, type, payload: args[0] ?? null });
  });
}

export function onEvent<T extends EventType>(type: T, listener: (payload: EventMap[T]) => void): () => void {
  const set = listeners.get(type) ?? new Set();
  set.add(listener as (payload: never) => void);
  listeners.set(type, set);
  return () => set.delete(listener as (payload: never) => void);
}
