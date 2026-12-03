import { listItems } from './store';

export function handleLegacy(msg: { command: string }) {
  switch (msg.command) {
    case 'legacy.ping':
      return ping();
    case 'legacy.count':
      return listItems().length;
    default:
      return null;
  }
}

function ping() {
  return 'pong';
}
