import { legacy } from './rpc';

export function SidePanel() {
  return <button onClick={() => legacy('legacy.ping')}>Ping</button>;
}
