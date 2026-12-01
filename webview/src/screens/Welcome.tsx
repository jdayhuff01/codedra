// Screen 1: Welcome (spec §2).
import { useEffect, useState } from 'react';
import type { ProjectStatus } from '../../../src/shared/protocol';
import type { Nav } from '../App';
import { request } from '../rpc';
import { formatDate } from '../format';

export function Welcome({ nav }: { nav: Nav }) {
  const [status, setStatus] = useState<ProjectStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    request('project.getStatus').then(setStatus, (err: Error) => setError(err.message));
  }, []);

  if (error) return <p className="error">{error}</p>;
  if (!status) return <p className="muted">Loading…</p>;

  if (!status.hasWorkspace) {
    return (
      <section className="screen">
        <h1>FlowMap</h1>
        <p>Open a folder in VS Code to map it.</p>
      </section>
    );
  }

  const startExisting = () => nav.go(status.hasMap ? 'map' : status.apiKeySet ? 'preflight' : 'setup');
  const last = status.lastScan;

  return (
    <section className="screen">
      <h1>FlowMap</h1>
      <p className="muted">
        Workspace: <strong>{status.workspaceName}</strong>
      </p>

      {!status.apiKeySet && (
        <p className="notice">
          You'll need an Anthropic API key before scanning.{' '}
          <button className="link" onClick={() => nav.go('setup')}>
            Set it up
          </button>
        </p>
      )}

      <div className="cards">
        <button className="card" onClick={startExisting}>
          <span className="card-title">{status.hasMap ? 'Open map' : 'Existing codebase'}</span>
          <span className="card-body">
            {status.hasMap
              ? 'Open the code map for this workspace.'
              : 'Map the folder that is open in VS Code: its routes, functions and how data moves between them.'}
          </span>
        </button>
        <button className="card" disabled>
          <span className="card-title">New codebase</span>
          <span className="card-body">Coming in a later phase.</span>
        </button>
      </div>

      {last && (
        <p className="muted">
          Last scan: {last.status} · {formatDate(last.startedAt)} · {last.filesTotal} source files
          {last.error && last.status !== 'complete' ? ` · ${last.error}` : ''}
        </p>
      )}

      <p>
        <button className="link" onClick={() => nav.go('setup')}>
          API key and models
        </button>
        {status.hasMap && (
          <>
            {' · '}
            <button className="link" onClick={() => nav.go('preflight')}>
              Scan again
            </button>
          </>
        )}
      </p>
    </section>
  );
}
