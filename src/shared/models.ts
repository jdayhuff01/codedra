// Models offered in Setup. Shared by the host (defaults, validation) and the webview (dropdowns).
// Keep in sync with the enum on codedra.models.* in package.json.

export interface ModelOption {
  id: string;
  label: string;
  /** Price per million tokens, input / output, in US dollars. */
  price: string;
  note: string;
}

export const MODEL_OPTIONS: readonly ModelOption[] = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', price: '$0.10 / $0.50', note: 'Fastest and cheapest' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', price: '$2 / $10', note: 'Balanced' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', price: '$4 / $20', note: 'Strong reasoning' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', price: '$8 / $40', note: 'Most capable, most expensive' },
];

export const DEFAULT_MODELS = {
  brief: 'claude-sonnet-5-5',
  describe: 'claude-haiku-5-5',
} as const;

export function isKnownModel(id: string): boolean {
  return MODEL_OPTIONS.some((m) => m.id === id);
}
