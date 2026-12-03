import { listItems, saveItem } from './store';

const handlers: Record<string, (payload: unknown) => unknown> = {
  'items.list': () => listItems(),
  'items.save': (payload) => saveItem(String(payload)),
  // Nothing sends this one.
  'items.export': () => listItems().join('\n'),
};

export async function handle(msg: { type: string; payload: unknown }) {
  const handler = handlers[msg.type];
  if (!handler) throw new Error(`Unknown message ${msg.type}`);
  return handler(msg.payload);
}
