// Screen 6: the Inspector (sidebar). Shows the selected box or route: what it is, its inputs and
// outputs, who calls it and what it calls, the flows it's part of, and its code.
import { useEffect, useState } from 'react';
import type {
  DatabaseDetail,
  FlowInfo,
  FrontendCallView,
  FrontendDetail,
  NodeDetail,
  NodeLink,
  SchemaColumnView,
  ScreenLink,
  SourceSnippet,
  TableDetail,
  TableUse,
} from '../../../src/shared/protocol';
import { GROUP_COLORS } from '../map/GroupNode';
import { KIND_LABEL } from '../map/kinds';
import { columnTitle } from '../map/TableNode';
import { onEvent, request } from '../rpc';

export function Inspector() {
  return (
    <>
      <ConnectClaude />
      <Details />
    </>
  );
}

function ConnectClaude() {
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    void request('mcp.status').then((s) => setConnected(s.connected));
    return onEvent('mcp.status', (s) => setConnected(s.connected));
  }, []);

  return (
    <div className="insp-connect">
      <button
        className="secondary"
        disabled={connected}
        onClick={() => void request('mcp.connect')}
        title={
          connected
            ? 'To set it up again, run "Codedra: Connect Claude Code" from the command palette'
            : 'Let Claude Code read this map and show walkthroughs on it'
        }
      >
        {connected ? 'Already connected' : 'Connect Claude Code'}
      </button>
    </div>
  );
}

function Details() {
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [flow, setFlow] = useState<FlowInfo | null>(null);
  const [source, setSource] = useState<SourceSnippet | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    request('selection.get').then(({ nodeId: id }) => setNodeId(id));
    const offs = [
      onEvent('selection.changed', ({ nodeId: id }) => setNodeId(id)),
      onEvent('scan.completed', () => setReloadKey((k) => k + 1)),
      onEvent('map.updated', () => setReloadKey((k) => k + 1)),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setSource(null);
    setFlow(null);
    if (!nodeId) {
      setDetail(null);
      return;
    }
    (async () => {
      const d = await request('node.get', { nodeId });
      if (cancelled) return;
      setDetail(d);
      if (!d) return;
      if (d.node.kind === 'route') {
        const f = await request('map.getFlow', { routeId: nodeId });
        if (!cancelled) setFlow(f);
      }
      if (d.node.filePath && d.node.kind !== 'route') {
        const s = await request('node.getSource', { nodeId });
        if (!cancelled) setSource(s);
      }
    })().catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [nodeId, reloadKey]);

  if (error) return <div className="inspector"><p className="error">{error}</p></div>;
  if (!nodeId || !detail) {
    return (
      <div className="inspector empty">
        <p className="muted">
          {nodeId ? 'This box is no longer on the map. Rescan to refresh.' : 'Select a box on the map, or a route in the list above, to see its details here.'}
        </p>
        <button className="secondary" onClick={openMap}>
          Open map
        </button>
      </div>
    );
  }

  const n = detail.node;
  const select = (id: string) => void request('selection.set', { nodeId: id });
  const hasCode = Boolean(n.filePath) && n.kind !== 'route';
  /** A screen, component or App-wide: shown by what the user does, not by function calls. */
  const isBox = n.kind === 'screen' || n.kind === 'component' || n.kind === 'app';
  /** A table or database read from the models (Database Schema plan). */
  const table = detail.table ?? null;
  const database = detail.database ?? null;
  const schemaId = database ? n.id : table?.database?.id ?? null;

  return (
    <div className="inspector">
      <header className="insp-header">
        <div className="insp-kind">{table ? 'Table' : database ? 'Database' : KIND_LABEL[n.kind]}</div>
        <h2 className="insp-title">
          {n.kind === 'route' ? (
            <>
              <span className={`fm-method method-${(n.httpMethod ?? '').toLowerCase()}`}>{n.httpMethod}</span> {n.routePath}
            </>
          ) : (
            n.name
          )}
        </h2>
        {n.filePath && (
          <button className="link insp-file" onClick={() => void request('node.openInEditor', { nodeId: n.id })} title="Open in editor">
            {n.filePath}
            {n.startLine ? `:${n.startLine}` : ''}
          </button>
        )}
        <div className="insp-tags">
          {detail.group && (
            <span className={`tag fm-group-tag group-c${detail.group.color % GROUP_COLORS}`} title={detail.group.description ?? undefined}>
              {detail.group.name}
            </span>
          )}
          {n.isAsync && <span className="tag">async</span>}
          {n.isExported && <span className="tag">exported</span>}
          {n.sccId && <span className="tag cycle">in a cycle</span>}
          {n.descriptionStatus === 'stale' && <span className="tag stale">description out of date</span>}
          {n.routePathResolved === false && <span className="tag unresolved">path not fully resolved</span>}
          {n.screenNames && n.screenNames.length > 0 && <span className="tag">registered as {n.screenNames.join(', ')}</span>}
          {n.suggested && <span className="tag">suggested screen</span>}
          {n.unused && <span className="tag stale">unused: no screen shows it</span>}
          {n.kind === 'component' && (n.usedOnScreens ?? 0) > 1 && <span className="tag">used on {n.usedOnScreens} screens</span>}
          {n.notCalledByApp && <span className="tag">not called by the app</span>}
          {table && <span className="tag mono">{table.tableName}</span>}
          {table && table.uses.length === 0 && <span className="tag stale">unused: no code on the map reads or writes it</span>}
          {(table || database) && <span className="tag">schema from code ({orm(table?.orm ?? database!.orm)})</span>}
        </div>
        <div className="insp-actions">
          {n.kind === 'route' ? (
            <button onClick={() => void request('map.showRoute', { routeId: n.id })}>Trace on map</button>
          ) : n.kind === 'screen' ? (
            <button onClick={() => void request('map.showScreen', { screenId: n.id })} title="The screen, its components, the routes it calls and the backend behind them">
              See end to end
            </button>
          ) : schemaId ? (
            <>
              <button onClick={() => void request('map.showDatabase', { databaseId: schemaId })} title="Every table in this database and how they link">
                Show schema
              </button>
              {table && (
                <button className="secondary" onClick={openMap}>
                  Show on map
                </button>
              )}
            </>
          ) : (
            <button className="secondary" onClick={openMap}>
              Show on map
            </button>
          )}
          {hasCode && (
            <button className="secondary" onClick={() => void request('node.openInEditor', { nodeId: n.id })}>
              Open in editor
            </button>
          )}
        </div>
      </header>

      <Section
        title={
          table
            ? 'What it holds'
            : database
              ? 'What it stores'
              : n.kind !== 'route'
                ? 'What it does'
                : n.httpMethod === 'MSG'
                  ? 'What this message does'
                  : n.httpMethod === 'CMD'
                    ? 'What this command does'
                    : n.httpMethod === 'EVENT'
                      ? 'What happens when the engine calls this'
                      : n.httpMethod === 'RPC'
                        ? 'What this network call does'
                        : 'What this route does'
        }
      >
        {n.description ? (
          <>
            <p>{n.description}</p>
            {n.descriptionStatus === 'stale' && (
              <p className="muted small">
                This may be out of date: the code or something around it changed since it was written.{' '}
                <button className="link" onClick={() => void request('descriptions.update')}>
                  Update descriptions
                </button>
              </p>
            )}
          </>
        ) : (
          <p className="muted">
            {n.descriptionStatus === 'failed' ? "This couldn't be described last time." : 'Not described yet.'}{' '}
            <button className="link" onClick={() => void request('descriptions.update')}>
              Update descriptions
            </button>{' '}
            to describe it (uses your Anthropic API key).
          </p>
        )}
      </Section>

      {n.kind !== 'db' && n.kind !== 'external' && (
        <ChangeRequest
          key={n.id}
          targetId={n.id}
          target={n.kind === 'route' ? `${n.httpMethod} ${n.routePath}` : n.name}
          isRoute={n.kind === 'route'}
          isBox={isBox}
        />
      )}

      {table && <TableSections table={table} onSelect={select} />}
      {database && <DatabaseSections database={database} onSelect={select} />}

      {detail.frontend && <FrontendSections frontend={detail.frontend} self={n.id} kind={n.kind} onSelect={select} />}

      {n.kind === 'component' && n.inputsDesc && n.inputsDesc.length > 0 && (
        <Section title="Props">
          <table className="insp-params">
            <tbody>
              {n.inputsDesc.map((p) => (
                <tr key={p.name}>
                  <td className="mono">{p.name}</td>
                  <td>{p.meaning}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      {n.kind === 'route' && detail.usedBy.length > 0 && (
        <Section title={`Used by · ${new Set(detail.usedBy.map((u) => u.fromId)).size} ${new Set(detail.usedBy.map((u) => u.fromId)).size === 1 ? 'screen' : 'screens'}`}>
          <ul className="insp-list">
            {detail.usedBy.map((u, i) => (
              <li key={`${u.id}-${i}`}>
                <button className="link" onClick={() => select(u.fromId)}>
                  {u.fromName}
                </button>
                <span className="muted small">
                  {' '}
                  {u.triggerKind === 'open' ? 'when it opens' : `“${u.label}”`}
                  {u.componentName ? ` · in ${u.componentName}` : ''}
                  {u.match === 'inferred' ? ' · inferred by the AI' : ''}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {n.kind === 'route' && flow && (
        <Section title={`Flow · ${flow.steps.length} steps`}>
          {n.routePathResolved === false && (
            <p className="muted small">Part of this path is computed at runtime, so it's shown as {'{?}'}.</p>
          )}
          <ol className="insp-flow">
            {flow.steps.map((s) => (
              <li key={s.order} style={{ paddingLeft: s.depth * 14 }}>
                <button className="link" onClick={() => select(s.toId)} title={s.callText ?? undefined}>
                  {s.toName}
                </button>
                <span className="muted small">
                  {' '}
                  {s.edgeKind !== 'call' && s.edgeKind !== 'handler' ? s.edgeKind : s.toKind === 'db' ? 'database' : s.toKind === 'external' ? 'service' : ''}
                  {s.fireAndForget ? ' · runs later' : ''}
                  {s.isBackEdge ? ' · loops back' : ''}
                </span>
              </li>
            ))}
          </ol>
        </Section>
      )}

      {n.kind !== 'route' && n.kind !== 'db' && n.kind !== 'external' && !isBox && (
        <Section title="Inputs and outputs">
          {n.params && n.params.length > 0 ? (
            <table className="insp-params">
              <tbody>
                {n.params.map((p) => {
                  const meaning = n.inputsDesc?.find((d) => d.name === p.name.replace(/^\*+/, ''))?.meaning;
                  return (
                    <tr key={p.name}>
                      <td className="mono">{p.name}</td>
                      <td>
                        {meaning && <div>{meaning}</div>}
                        {p.type && <div className="mono muted small">{p.type}</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className="muted">No inputs.</p>
          )}
          <p>
            <span className="muted">Returns </span>
            <span className="mono">{n.returnsType ?? (n.isAsync ? 'a promise (type not written)' : 'type not written')}</span>
          </p>
          {n.outputsDesc && n.outputsDesc.length > 0 && (
            <ul className="insp-list insp-outputs">
              {n.outputsDesc.map((o) => (
                <li key={o.name}>
                  <span className="mono">{o.name}</span>: {o.meaning}
                </li>
              ))}
            </ul>
          )}
          {n.throws && n.throws.length > 0 && (
            <p>
              <span className="muted">Can raise </span>
              <span className="mono">{n.throws.join(', ')}</span>
            </p>
          )}
        </Section>
      )}

      {!isBox && !table && !database && <Links title="Called by" links={detail.callers} onSelect={select} empty="Nothing on the map calls this." />}
      {n.kind !== 'route' && !isBox && !table && !database && <Links title="Calls" links={detail.callees} onSelect={select} empty="Calls nothing on the map." />}

      {detail.flows.length > 0 && n.kind !== 'route' && (
        <Section title={`Part of ${detail.flows.length} ${detail.flows.length === 1 ? 'flow' : 'flows'}`}>
          <ul className="insp-list">
            {detail.flows.map((f) => (
              <li key={f.routeId}>
                <button className="link" onClick={() => void request('map.showRoute', { routeId: f.routeId })}>
                  {f.name}
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {detail.cycleMembers.length > 0 && (
        <Section title="Cycle">
          <p className="muted small">These functions call each other, and are described together.</p>
          <ul className="insp-list">
            {detail.cycleMembers.map((m) => (
              <li key={m.id}>
                <button className="link" onClick={() => select(m.id)}>
                  {m.name}
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {detail.unresolved.length > 0 && (
        <Section title="Not linked">
          <p className="muted small">Calls neither the parser nor the AI could follow with evidence from the code.</p>
          <ul className="insp-list">
            {detail.unresolved.map((u, i) => (
              <li key={i}>
                <code>{u.callText}</code> <span className="muted small">line {u.callLine}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {hasCode && (
        <Section title="Code">
          {source ? (
            <>
              {!source.upToDate && <p className="notice small">This file changed since the last scan, so the lines may have moved. Rescan to refresh.</p>}
              <pre className="insp-code">
                <code>
                  {source.code.split('\n').map((line, i) => (
                    <span key={i} className="code-line">
                      <span className="line-no">{source.startLine + i}</span>
                      {line}
                      {'\n'}
                    </span>
                  ))}
                </code>
              </pre>
              {n.endLine && source.endLine < n.endLine && <p className="muted small">Cut short. Open in the editor to see the rest.</p>}
            </>
          ) : (
            <p className="muted">Couldn't read the file.</p>
          )}
        </Section>
      )}
    </div>
  );
}

/**
 * Screen 7: Send to agent. The user describes a change; Codedra packages it with the code and context
 * around this box and hands it to Claude Code in a terminal (or copies it to the clipboard).
 */
function ChangeRequest({ targetId, target, isRoute, isBox }: { targetId: string; target: string; isRoute: boolean; isBox: boolean }) {
  const [prompt, setPrompt] = useState('');
  const [preview, setPreview] = useState<{ markdown: string; characters: number } | null>(null);
  const [destination, setDestination] = useState<'claude_code' | 'clipboard' | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    request('handoff.destination').then((d) => setDestination(d.destination), () => setDestination(null));
  }, []);

  const ready = prompt.trim().length > 0 && !busy;

  const showPreview = async () => {
    if (preview) {
      setPreview(null);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      setPreview(await request('handoff.preview', { targetId, prompt }));
    } catch (err) {
      setMessage({ kind: 'error', text: (err as Error).message });
    }
    setBusy(false);
  };

  const send = async () => {
    if (!ready) return;
    setBusy(true);
    setMessage(null);
    try {
      const sent = await request('handoff.send', { targetId, prompt });
      setDestination(sent.destination);
      setMessage({
        kind: 'ok',
        text:
          sent.destination === 'claude_code'
            ? `Sent to Claude Code in a new terminal. The request is saved in ${sent.filePath}. The map updates as it changes files; click Update afterwards to refresh descriptions.`
            : `Copied to the clipboard (and saved in ${sent.filePath}). Paste it into your coding agent.`,
      });
      setPrompt('');
      setPreview(null);
    } catch (err) {
      setMessage({ kind: 'error', text: (err as Error).message });
    }
    setBusy(false);
  };

  return (
    <Section title="Ask for a change">
      <textarea
        className="insp-request"
        rows={3}
        value={prompt}
        placeholder={isRoute ? `What should change in ${target}? e.g. "Refund the card if saving the order fails"` : `What should change in ${target}?`}
        onChange={(e) => {
          setPrompt(e.target.value);
          if (preview) setPreview(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void send();
        }}
        spellCheck
      />
      <div className="insp-actions">
        <button onClick={() => void send()} disabled={!ready} title="Ctrl+Enter">
          {destination === 'clipboard' ? 'Copy for an agent' : 'Send to Claude Code'}
        </button>
        <button className="secondary" onClick={() => void showPreview()} disabled={!ready && !preview}>
          {preview ? 'Hide preview' : 'Preview'}
        </button>
      </div>
      <p className="muted small">
        {isRoute
          ? 'Sends your request with this route’s whole flow and its handler’s code.'
          : isBox
            ? 'Sends your request with this code, its components, the helpers it calls the backend through, and the backend flow behind each route it calls.'
            : 'Sends your request with this code, the code it calls, who calls it, and the flows it’s part of.'}
        {destination === 'clipboard' && ' Claude Code isn’t installed, so it’s copied to the clipboard instead.'}
      </p>
      {message && <p className={message.kind === 'ok' ? 'success small' : 'error small'}>{message.text}</p>}
      {preview && (
        <>
          <p className="muted small">{preview.characters.toLocaleString()} characters</p>
          <pre className="insp-preview">{preview.markdown}</pre>
        </>
      )}
    </Section>
  );
}

/** A screen's, component's or App-wide's backend calls by trigger, and what it shows and opens (spec §4e step 11). */
function FrontendSections({ frontend, self, kind, onSelect }: { frontend: FrontendDetail; self: string; kind: string; onSelect: (id: string) => void }) {
  const byLabel = new Map<string, FrontendCallView[]>();
  for (const c of frontend.calls) byLabel.set(c.label, [...(byLabel.get(c.label) ?? []), c]);
  const screenLinks = (title: string, links: ScreenLink[], withLabel: boolean) =>
    links.length > 0 && (
      <Section title={`${title} · ${links.length}`}>
        <ul className="insp-list">
          {links.map((l) => (
            <li key={l.nodeId}>
              <button className="link" onClick={() => onSelect(l.nodeId)}>
                {l.name}
              </button>
              {withLabel && l.label && <span className="muted small"> “{l.label}”</span>}
            </li>
          ))}
        </ul>
      </Section>
    );
  return (
    <>
      <Section title={`Backend calls · ${frontend.calls.length}`}>
        {frontend.calls.length === 0 ? (
          <p className="muted">{kind === 'component' ? 'Makes no backend calls of its own.' : 'Makes no backend calls.'}</p>
        ) : (
          [...byLabel].map(([label, calls]) => (
            <div key={label} className="insp-trigger">
              <div className={`insp-trigger-label${calls[0].triggerKind === 'open' ? ' open' : ''}`}>{label}</div>
              <ul className="insp-list">
                {calls.map((c) => (
                  <li key={c.id}>
                    {c.routeId ? (
                      <button className="link" onClick={() => onSelect(c.routeId!)}>
                        {c.routeName}
                      </button>
                    ) : c.externalName ? (
                      <span>{c.externalName} <span className="muted small">(service)</span></span>
                    ) : (
                      <span className="error">
                        {c.method} {c.path}{' '}
                        <span className="small">
                          {c.method === 'MSG'
                            ? c.match === 'unresolved'
                              ? "(message name couldn't be worked out)"
                              : '(nothing in the extension handles this message)'
                            : c.match === 'unresolved'
                              ? "(URL couldn't be worked out)"
                              : '(no matching route)'}
                        </span>
                      </span>
                    )}
                    {c.match === 'inferred' && <span className="muted small"> · inferred by the AI</span>}
                    {(c.componentName || c.via.length > 0) && (
                      <div className="muted small">
                        {c.componentName && c.fromId !== self ? (
                          <>
                            in{' '}
                            <button className="link" onClick={() => onSelect(c.fromId)}>
                              {c.componentName}
                            </button>
                            {c.via.length ? ' · ' : ''}
                          </>
                        ) : null}
                        {c.via.length > 0 && (
                          <>
                            via{' '}
                            {c.via.map((v, i) => (
                              <span key={v.id}>
                                {i > 0 && ' → '}
                                <button className="link" onClick={() => onSelect(v.id)}>
                                  {v.name}
                                </button>
                              </span>
                            ))}
                          </>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </Section>
      {frontend.listens.length > 0 && (
        <Section title={`Listens for · ${frontend.listens.length}`}>
          <p className="muted small">Messages the extension sends here.</p>
          <ul className="insp-list">
            {frontend.listens.map((l) => (
              <li key={`${l.name}|${l.componentName ?? ''}`}>
                <span className="mono">{l.name}</span>
                {l.componentName && <span className="muted small"> in {l.componentName}</span>}
                {l.file && (
                  <span className="muted small">
                    {' '}
                    · {l.file.split('/').pop()}
                    {l.line ? `:${l.line}` : ''}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {screenLinks('Shows', frontend.shows, false)}
      {screenLinks(kind === 'component' ? 'Shown in' : 'Shown by', frontend.shownBy, false)}
      {screenLinks('Opens', frontend.opens, true)}
      {screenLinks('Opened from', frontend.openedBy, true)}
    </>
  );
}

const orm = (name: string) => (name === 'prisma' ? 'Prisma' : name === 'sqlalchemy' ? 'SQLAlchemy' : name);

/** A table read from the models: its columns, rules, relations, and the code that reads and writes it. */
function TableSections({ table, onSelect }: { table: TableDetail; onSelect: (id: string) => void }) {
  const reads = table.uses.filter((u) => u.access === 'read');
  const writes = table.uses.filter((u) => u.access === 'write');
  const other = table.uses.filter((u) => u.access !== 'read' && u.access !== 'write');
  const useList = (title: string, uses: TableUse[]) =>
    uses.length > 0 && (
      <div className="insp-trigger">
        <div className="insp-trigger-label">{title}</div>
        <ul className="insp-list">
          {uses.map((u, i) => (
            <li key={`${u.nodeId}-${i}`}>
              <button className="link" onClick={() => onSelect(u.nodeId)}>
                {u.name}
              </button>
              <span className="muted small">
                {' '}
                {KIND_LABEL[u.kind].toLowerCase()}
                {u.callLine ? ` · line ${u.callLine}` : ''}
              </span>
              {u.routes.length > 0 && (
                <div className="muted small">
                  in{' '}
                  {u.routes.map((r, j) => (
                    <span key={r.id}>
                      {j > 0 && ', '}
                      <button className="link" onClick={() => void request('map.showRoute', { routeId: r.id })}>
                        {r.name}
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    );
  return (
    <>
      <Section title={`Columns · ${table.columns.length}`}>
        <p className="muted small">
          Read from the {orm(table.orm)} model{table.database ? ' in ' : ''}
          {table.database && (
            <button className="link" onClick={() => void request('map.showDatabase', { databaseId: table.database!.id })}>
              {table.database.name}
            </button>
          )}
          , not from the live database.
        </p>
        <table className="insp-params insp-columns">
          <tbody>
            {table.columns.map((c) => (
              <tr key={c.name} title={columnTitle(c)}>
                <td className="insp-column-key">{c.primaryKey ? '🔑' : c.foreignKey ? '↗' : ''}</td>
                <td className="mono">
                  {c.name}
                  {c.attr && <div className="muted small">{c.attr} in the code</div>}
                </td>
                <td>
                  {c.type && <div className="mono small">{c.type}</div>}
                  <div className="muted small">{columnNotes(c)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {table.constraints.length > 0 && (
          <>
            <p className="muted small">Rules across columns</p>
            <ul className="insp-list">
              {table.constraints.map((c) => (
                <li key={c} className="mono small">
                  {c}
                </li>
              ))}
            </ul>
          </>
        )}
      </Section>

      {table.relations.length > 0 && (
        <Section title={`Relations · ${table.relations.length}`}>
          <ul className="insp-list">
            {table.relations.map((r) => (
              <li key={r.name}>
                <span className="mono">{r.name}</span>
                <span className="muted small"> → {r.cardinality === 'many' ? 'many ' : r.cardinality === 'one' ? 'one ' : ''}</span>
                {r.targetId ? (
                  <button className="link" onClick={() => onSelect(r.targetId!)}>
                    {r.targetName}
                  </button>
                ) : (
                  <span title="Codedra couldn't find this model in the code">{r.targetName} ?</span>
                )}
                {r.through && <span className="muted small"> · through {r.through}</span>}
                {r.custom && <div className="notice small">Linked in code, with no foreign key in the database: nothing stops rows pointing at something that's gone.</div>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {table.referencedBy.length > 0 && (
        <Section title={`Pointed at by · ${table.referencedBy.length}`}>
          <ul className="insp-list">
            {table.referencedBy.map((r) => (
              <li key={`${r.id}.${r.column}`}>
                <button className="link" onClick={() => onSelect(r.id)}>
                  {r.name}
                </button>
                <span className="muted small mono"> .{r.column}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={`Used by · ${new Set(table.uses.map((u) => u.nodeId)).size}`}>
        {table.uses.length === 0 ? (
          <p className="muted">No code on the map reads or writes this table.</p>
        ) : (
          <>
            {useList(`Writes · ${writes.length}`, writes)}
            {useList(`Reads · ${reads.length}`, reads)}
            {useList(`Other · ${other.length}`, other)}
          </>
        )}
      </Section>
    </>
  );
}

function columnNotes(c: SchemaColumnView): string {
  const notes = [];
  if (c.primaryKey) notes.push('primary key');
  if (c.foreignKey) {
    notes.push(`→ ${c.foreignKey.table}${c.foreignKey.column ? `.${c.foreignKey.column}` : ''}${c.foreignKey.onDelete ? ` (on delete ${c.foreignKey.onDelete.toLowerCase()})` : ''}`);
  }
  if (!c.primaryKey) notes.push(c.nullable ? 'optional' : 'required');
  if (c.unique && !c.primaryKey) notes.push('unique');
  if (c.indexed) notes.push('indexed');
  if (c.default) notes.push(`default ${c.default}`);
  if (c.from) notes.push(`from ${c.from}`);
  return notes.join(' · ');
}

/** A database read from the models: its tables, the groups that use it, and where it was read from. */
function DatabaseSections({ database, onSelect }: { database: DatabaseDetail; onSelect: (id: string) => void }) {
  return (
    <>
      <Section title={`Tables · ${database.tables.length}`}>
        <ul className="insp-list">
          {database.tables.map((t) => (
            <li key={t.id}>
              <button className="link" onClick={() => onSelect(t.id)}>
                {t.name}
              </button>
              <span className="muted small mono"> {t.tableName}</span>
              <span className="muted small">
                {' '}
                · {t.columns} {t.columns === 1 ? 'column' : 'columns'}
                {t.unused ? ' · unused' : ''}
              </span>
              {t.description && <div className="muted small">{t.description}</div>}
            </li>
          ))}
        </ul>
      </Section>
      {database.groups.length > 0 && (
        <Section title={`Used by · ${database.groups.length} ${database.groups.length === 1 ? 'group' : 'groups'}`}>
          <ul className="insp-list">
            {database.groups.map((g) => (
              <li key={g.id}>
                {g.name}
                <span className="muted small">
                  {' '}
                  · reads {g.reads} · writes {g.writes}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section title="Read from">
        <p className="muted small">The {orm(database.orm)} models in these files. Codedra never connects to the database.</p>
        <ul className="insp-list">
          {database.files.map((f) => (
            <li key={f} className="mono small">
              {f}
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="insp-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function Links({ title, links, onSelect, empty }: { title: string; links: NodeLink[]; onSelect: (id: string) => void; empty: string }) {
  return (
    <Section title={`${title}${links.length ? ` · ${links.length}` : ''}`}>
      {links.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <ul className="insp-list">
          {links.map((l) => (
            <li key={l.edgeId}>
              <button className="link" onClick={() => onSelect(l.nodeId)}>
                {l.name}
              </button>
              <span className="muted small">
                {' '}
                {l.edgeKind !== 'call' ? l.edgeKind : KIND_LABEL[l.kind].toLowerCase()}
                {l.callLine ? ` · line ${l.callLine}` : ''}
                {l.fireAndForget ? ' · runs later' : ''}
                {l.source === 'llm_inferred' ? ' · inferred by the AI' : ''}
              </span>
              {l.dataDesc && <div className="insp-data">Passes {l.dataDesc}</div>}
              {l.callText && l.edgeKind === 'call' && <code className="insp-call">{l.callText}</code>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Opens the map panel, centred on the current selection. */
function openMap() {
  void request('map.showMap');
}
