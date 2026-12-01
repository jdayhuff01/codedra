// Screen 3: Scan preflight (spec §2). Repo stats only: no cost estimate in Phase 1.
import { useCallback, useEffect, useState } from 'react';
import type { PreflightResult } from '../../../src/shared/protocol';
import type { Nav } from '../App';
import { formatNumber } from '../format';
import { request } from '../rpc';

export function Preflight({ nav, onStarted }: { nav: Nav; onStarted: (scanId: string) => void }) {
  const [excludedFolders, setExcludedFolders] = useState<string[]>([]);
  const [extraPatterns, setExtraPatterns] = useState('');
  const [result, setResult] = useState<PreflightResult | null>(null);
  const [folders, setFolders] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const exclude = useCallback(
    () => [
      ...excludedFolders.map((f) => `/${f}/`),
      ...extraPatterns
        .split('\n')
        .map((p) => p.trim())
        .filter(Boolean),
    ],
    [excludedFolders, extraPatterns],
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await request('scan.preflight', { exclude: exclude() });
      setResult(r);
      // Keep folders the user unchecked in the list, so they can be checked again.
      setFolders((prev) => [...new Set([...prev, ...r.topLevelFolders.map((f) => f.name)])].sort());
    } catch (err) {
      setError((err as Error).message);
    }
    setLoading(false);
  }, [exclude]);

  useEffect(() => {
    void refresh();
    // Only on first load; later refreshes are triggered by the Refresh button.
  }, []);

  const toggleFolder = (name: string) =>
    setExcludedFolders((prev) => (prev.includes(name) ? prev.filter((f) => f !== name) : [...prev, name]));

  const start = async () => {
    try {
      const { scanId } = await request('scan.start', { exclude: exclude() });
      onStarted(scanId);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const fileCount = (name: string) => result?.topLevelFolders.find((f) => f.name === name)?.files;

  return (
    <section className="screen">
      <button className="link back" onClick={() => nav.go('welcome')}>
        ← Back
      </button>
      <h1>Scan this workspace</h1>
      {error && <p className="error">{error}</p>}
      {!result && loading && <p className="muted">Looking through the workspace…</p>}

      {result && (
        <>
          <div className="stats">
            <Stat label="Source files" value={formatNumber(result.files)} />
            <Stat label="Lines" value={formatNumber(result.lines)} />
            <Stat label="Will be mapped" value={formatNumber(result.supportedFiles)} />
            <Stat label="Skipped" value={formatNumber(result.skippedFiles)} />
          </div>

          <h2>Frameworks</h2>
          {result.frameworks.supported.length === 0 && result.frameworks.unsupported.length === 0 && (
            <p className="muted">No backend framework detected. Functions will be mapped, but there will be no routes.</p>
          )}
          <ul className="plain">
            {result.frameworks.supported.map((f) => (
              <li key={f}>
                <span className="badge ok">supported</span> {f}
              </li>
            ))}
            {result.frameworks.unsupported.map((f) => (
              <li key={f}>
                <span className="badge warn">not supported yet</span> {f}: routes won't be detected
              </li>
            ))}
          </ul>

          <h2>Languages</h2>
          <table>
            <thead>
              <tr>
                <th>Language</th>
                <th className="num">Files</th>
                <th className="num">Lines</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {result.languages.map((l) => (
                <tr key={l.language}>
                  <td>{l.language}</td>
                  <td className="num">{formatNumber(l.files)}</td>
                  <td className="num">{formatNumber(l.lines)}</td>
                  <td>{l.supported ? '' : <span className="muted">skipped in Phase 1</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {folders.length > 0 && (
        <>
          <h2>Folders</h2>
          <p className="muted">
            .gitignore files and common build and dependency folders (node_modules, .venv, dist…) are already left out.
          </p>
          <ul className="plain">
            {folders.map((name) => (
              <li key={name}>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={!excludedFolders.includes(name)}
                    onChange={() => toggleFolder(name)}
                  />
                  {name}/ <span className="muted">{fileCount(name) !== undefined ? `${fileCount(name)} files` : ''}</span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}

      <label className="field">
        <span>Other patterns to exclude (gitignore syntax, one per line)</span>
        <textarea rows={3} value={extraPatterns} onChange={(e) => setExtraPatterns(e.target.value)} spellCheck={false} />
      </label>

      <div className="actions">
        <button className="secondary" onClick={refresh} disabled={loading}>
          {loading ? 'Counting…' : 'Refresh counts'}
        </button>
        <button onClick={start} disabled={loading || !result}>
          Start scan
        </button>
      </div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}
