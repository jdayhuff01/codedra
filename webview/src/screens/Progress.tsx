// Screen 4: Scan progress and finish summary (spec §2): stage list with progress, live token and cost
// counter, Cancel, errors per stage, and a summary with "Open map" and "Open app brief".
import { useEffect, useRef, useState } from 'react';
import type { MapOverview, ScanInfo, ScanProgressEvent, ScanStage } from '../../../src/shared/protocol';
import type { Nav } from '../App';
import { formatNumber } from '../format';
import { onEvent, request } from '../rpc';

const STAGES: { stage: ScanStage; label: string; unit: string; llm: boolean }[] = [
  { stage: 'indexing', label: 'Indexing files', unit: 'files found', llm: false },
  { stage: 'parsing', label: 'Parsing', unit: 'files', llm: false },
  { stage: 'resolving', label: 'Resolving calls', unit: 'files', llm: false },
  { stage: 'routes', label: 'Detecting routes', unit: '', llm: false },
  { stage: 'brief', label: 'Writing app brief', unit: '', llm: true },
  { stage: 'gap_fill', label: 'Gap fill', unit: 'calls', llm: true },
  { stage: 'validating', label: 'Validating', unit: '', llm: true },
  { stage: 'analyzing', label: 'Analyzing graph and building flows', unit: '', llm: false },
  { stage: 'describing', label: 'Describing functions and flows', unit: 'done', llm: true },
  { stage: 'grouping', label: 'Grouping features', unit: '', llm: true },
];

export function Progress({ nav, scanId }: { nav: Nav; scanId: string | null }) {
  const [progress, setProgress] = useState<ScanProgressEvent | null>(null);
  const [scan, setScan] = useState<ScanInfo | null>(null);
  const [failure, setFailure] = useState<{ stage: ScanStage | null; error: string } | null>(null);
  const [overview, setOverview] = useState<MapOverview | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const seen = useRef(new Set<ScanStage>());

  useEffect(() => {
    if (!scanId) return;
    seen.current = new Set();
    const offs = [
      onEvent('scan.progress', (p) => {
        if (p.scanId !== scanId) return;
        seen.current.add(p.stage);
        setProgress(p);
      }),
      onEvent('scan.completed', (s) => s.id === scanId && setScan(s)),
      onEvent('scan.failed', (f) => f.scanId === scanId && setFailure({ stage: f.stage, error: f.error })),
      onEvent('map.updated', () => setMapReady(true)),
    ];
    // The scan may have finished before this screen subscribed.
    request('scan.get', { scanId }).then((s) => {
      if (s?.status === 'complete') setScan(s);
      else if (s && (s.status === 'failed' || s.status === 'cancelled')) setFailure({ stage: s.stage, error: s.error ?? s.status });
    });
    return () => offs.forEach((off) => off());
  }, [scanId]);

  useEffect(() => {
    if (scan) request('map.getOverview').then(setOverview);
  }, [scan]);

  if (!scanId) {
    return (
      <section className="screen">
        <p className="muted">No scan running.</p>
        <button onClick={() => nav.go('preflight')}>Start a scan</button>
      </section>
    );
  }

  const finished = Boolean(scan || failure);
  const current: ScanStage | null = finished ? null : progress?.stage ?? 'indexing';
  const llmRan = STAGES.some((s) => s.llm && seen.current.has(s.stage)) || (scan?.inputTokens ?? 0) > 0;
  const tokens = scan ? scan.inputTokens + scan.outputTokens : progress?.tokens ?? 0;
  const cost = scan ? scan.costUsd : progress?.costUsd ?? 0;

  return (
    <section className="screen">
      <h1>{scan ? 'Scan complete' : failure ? 'Scan stopped' : 'Scanning…'}</h1>

      <ol className="stages">
        {STAGES.map(({ stage, label, unit, llm }) => {
          const wasSeen = seen.current.has(stage);
          const state =
            stage === current
              ? 'active'
              : failure && stage === failure.stage
                ? 'stopped'
                : wasSeen
                  ? 'done'
                  : scan && llm && !llmRan
                    ? 'later'
                    : scan
                      ? 'done'
                      : 'waiting';
          return (
            <li key={stage} className={`stage ${state}`}>
              <span className="stage-label">{label}</span>
              <span className="stage-detail">
                {state === 'later' && 'skipped: no API key'}
                {state === 'active' && progress?.stage === stage && unit && progress.total > 0 &&
                  (stage === 'indexing' ? `${formatNumber(progress.done)} ${unit}` : `${formatNumber(progress.done)} of ${formatNumber(progress.total)} ${unit}`)}
                {state === 'active' && stage === 'indexing' && progress?.stage === 'indexing' && progress.total === 0 && `${formatNumber(progress.done)} files found`}
                {state === 'stopped' && 'stopped here'}
              </span>
            </li>
          );
        })}
      </ol>

      {(llmRan || tokens > 0) && (
        <p className="muted cost-line">
          {formatNumber(tokens)} tokens · ${cost.toFixed(cost < 1 ? 3 : 2)}
          {!finished && ' so far'}
        </p>
      )}

      {!finished && (
        <div className="actions">
          <button className="secondary" onClick={() => request('scan.cancel', { scanId })}>
            Cancel
          </button>
          {mapReady && (
            <button className="secondary" onClick={() => nav.go('map')} title="The map is ready; descriptions keep arriving while you look">
              Open map now
            </button>
          )}
        </div>
      )}

      {failure && (
        <p className="error">
          {failure.error}
          {mapReady && ' The map from the parser is still saved and can be opened.'}
        </p>
      )}

      {scan && overview && <Summary scan={scan} overview={overview} llmRan={llmRan} />}

      {finished && (
        <div className="actions">
          {scan || mapReady ? <button onClick={() => nav.go('map')}>Open map</button> : <button onClick={() => nav.go('welcome')}>Done</button>}
          {scan && llmRan && (
            <button className="secondary" onClick={() => void request('brief.open')}>
              Open app brief
            </button>
          )}
          <button className="secondary" onClick={() => nav.go('preflight')}>
            Scan again
          </button>
        </div>
      )}
    </section>
  );
}

function Summary({ scan, overview, llmRan }: { scan: ScanInfo; overview: MapOverview; llmRan: boolean }) {
  const t = overview.totals;
  const functions = t.functions + t.middleware + t.dependencies;
  const stats: [number | string, string][] = [
    [scan.filesParsed, 'Files parsed'],
    [t.routes, 'Routes'],
    [functions, 'Functions'],
    [t.databases + t.services, 'Databases and services'],
    [t.edges, 'Connections'],
    [t.unresolved, 'Calls not resolved'],
  ];
  if (llmRan) {
    stats.push([scan.nodesDescribed, 'Boxes described'], [scan.edgesInferred, 'Connections inferred'], [scan.edgesRejected, 'Inferences rejected']);
  }
  return (
    <>
      <div className="stats">
        {stats.map(([value, label]) => (
          <div className="stat" key={label}>
            <span className="stat-value">{typeof value === 'number' ? formatNumber(value) : value}</span>
            <span className="stat-label">{label}</span>
          </div>
        ))}
      </div>
      <p className="muted">
        {formatNumber(scan.filesSkipped)} files skipped
        {t.parseErrors > 0 && `, ${formatNumber(t.parseErrors)} couldn't be parsed`}
        {t.cycles > 0 && `. ${formatNumber(t.cycles)} ${t.cycles === 1 ? 'cycle' : 'cycles'} (functions that call each other) found`}.
        {!llmRan && ' Descriptions, the app brief and feature groups need an Anthropic API key: add one in Setup and scan again.'}
        {llmRan && scan.edgesRejected > 0 && ` Inferences are rejected when the evidence the AI cited isn't in the code.`}
      </p>
      {overview.routes.length > 0 && (
        <table className="routes">
          <thead>
            <tr>
              <th>Method</th>
              <th>Route</th>
              <th>Steps</th>
            </tr>
          </thead>
          <tbody>
            {overview.routes.map((r) => (
              <tr key={r.id}>
                <td className="method">{r.method}</td>
                <td>
                  <code>{r.path}</code>
                  {!r.resolved && <span className="muted"> (part of the path couldn't be worked out)</span>}
                </td>
                <td>{r.stepCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
