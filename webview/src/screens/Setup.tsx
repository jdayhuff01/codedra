// Screen 2: Setup / API key (spec §2).
import { useEffect, useState } from 'react';
import { DEFAULT_MODELS, MODEL_OPTIONS } from '../../../src/shared/models';
import type { ModelSettings, TestConnectionResult } from '../../../src/shared/protocol';
import type { Nav } from '../App';
import { request } from '../rpc';

export function Setup({ nav }: { nav: Nav }) {
  const [keySet, setKeySet] = useState(false);
  const [key, setKey] = useState('');
  const [models, setModels] = useState<ModelSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [test, setTest] = useState<TestConnectionResult | null>(null);

  useEffect(() => {
    request('project.getStatus').then((s) => setKeySet(s.apiKeySet));
    request('settings.get').then((s) => setModels(s.models));
  }, []);

  const save = async (): Promise<boolean> => {
    if (!models) return false;
    try {
      if (key.trim()) {
        await request('settings.saveApiKey', { key });
        setKey('');
        setKeySet(true);
      }
      await request('settings.save', { models });
      return true;
    } catch (err) {
      setMessage({ kind: 'error', text: (err as Error).message });
      return false;
    }
  };

  const onSave = async () => {
    setBusy(true);
    setMessage(null);
    if (await save()) setMessage({ kind: 'ok', text: 'Saved.' });
    setBusy(false);
  };

  const onTest = async () => {
    setBusy(true);
    setMessage(null);
    setTest(null);
    if (await save()) {
      try {
        setTest(await request('settings.testConnection'));
      } catch (err) {
        setMessage({ kind: 'error', text: (err as Error).message });
      }
    }
    setBusy(false);
  };

  if (!models) return <p className="muted">Loading…</p>;

  return (
    <section className="screen">
      <button className="link back" onClick={() => nav.go('welcome')}>
        ← Back
      </button>
      <h1>API key and models</h1>
      <p className="muted">
        FlowMap uses your own Anthropic API key. It's stored in VS Code's secret storage on this computer and
        never written to the project.
      </p>

      <label className="field">
        <span>Anthropic API key</span>
        <input
          type="password"
          value={key}
          placeholder={keySet ? 'Saved. Enter a new key to replace it.' : 'sk-ant-…'}
          onChange={(e) => setKey(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </label>

      <ModelSelect
        label="Model for the app brief"
        hint="Runs once per scan."
        defaultId={DEFAULT_MODELS.brief}
        value={models.brief}
        onChange={(brief) => setModels({ ...models, brief })}
      />

      <ModelSelect
        label="Model for descriptions and impact reviews"
        hint="Runs once per function, so cost scales with the size of the codebase."
        defaultId={DEFAULT_MODELS.describe}
        value={models.describe}
        onChange={(describe) => setModels({ ...models, describe })}
      />

      <div className="actions">
        <button onClick={onSave} disabled={busy}>
          Save
        </button>
        <button className="secondary" onClick={onTest} disabled={busy || (!keySet && !key.trim())}>
          {busy ? 'Working…' : 'Test connection'}
        </button>
        {keySet && (
          <button className="secondary" onClick={() => nav.go('preflight')} disabled={busy}>
            Continue to scan →
          </button>
        )}
      </div>

      {message && <p className={message.kind === 'ok' ? 'success' : 'error'}>{message.text}</p>}

      {test && (
        <div className={test.ok ? 'success' : 'error'}>
          {test.ok ? (
            <p>Connected in {test.latencyMs} ms. Both models are available.</p>
          ) : (
            <p>{test.error}</p>
          )}
          {test.models.length > 0 && (
            <ul>
              {test.models.map((m) => (
                <li key={m.model}>
                  {m.ok ? '✓' : '✗'} {m.model}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function ModelSelect(props: {
  label: string;
  hint: string;
  value: string;
  defaultId: string;
  onChange: (id: string) => void;
}) {
  return (
    <label className="field">
      <span>{props.label}</span>
      <select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        {MODEL_OPTIONS.map((m) => (
          <option key={m.id} value={m.id}>
            {`${m.label} — ${m.note} (${m.price} per 1M tokens)${m.id === props.defaultId ? ' · default' : ''}`}
          </option>
        ))}
      </select>
      <small className="muted">{props.hint}</small>
    </label>
  );
}
