// Screen 10: the Agent (Phase 2 spec §8). The chat, the tools it runs, approval prompts, and the change it
// has made with Apply and Discard. All state lives in the extension host; this view fetches it again
// whenever it hears that a session changed.
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentChangeView,
  AgentEffort,
  AgentItem,
  AgentPending,
  AgentPlan,
  AgentSessionSummary,
  AgentSessionView,
  AgentState,
  PlanStepStatus,
} from '../../../src/shared/protocol';
import { onEvent, request } from '../rpc';

const EFFORTS: { value: AgentEffort; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
];

interface Live {
  text: string;
  note: string;
}
const NOTHING: Live = { text: '', note: '' };

const dollars = (n: number) => `$${n.toFixed(2)}`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function Agent() {
  const [state, setState] = useState<AgentState | null>(null);
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [session, setSession] = useState<AgentSessionView | null>(null);
  const [live, setLive] = useState<Live>(NOTHING);
  const [draft, setDraft] = useState('');
  const [newEffort, setNewEffort] = useState<AgentEffort | null>(null);
  const [planFirst, setPlanFirst] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<string | null>(null);
  const fetches = useRef(0);
  const itemCount = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  current.current = sessionId;

  const refreshState = useCallback(() => {
    request('agent.getState').then(setState, (e) => setError(message(e)));
    request('agent.listSessions').then(setSessions, () => undefined);
  }, []);

  const refreshSession = useCallback(async (id: string) => {
    const fetch = ++fetches.current;
    const next = await request('agent.getSession', { sessionId: id });
    if (fetch !== fetches.current || current.current !== id) return; // a newer fetch is on its way
    // Once the reply is saved it shows up in the items, so the streamed copy goes.
    if (!next || next.items.length !== itemCount.current || next.status !== 'running') setLive(NOTHING);
    itemCount.current = next?.items.length ?? 0;
    setSession(next);
  }, []);

  useEffect(() => {
    refreshState();
    // An API key or a git repository may have been added while the view was in the background.
    window.addEventListener('focus', refreshState);
    // A session already working (the view was closed and opened again).
    request('agent.listSessions').then(
      (all) => {
        const working = all.find((s) => s.status === 'running' || s.status === 'waiting_user');
        if (working) setSessionId((id) => id ?? working.id);
      },
      () => undefined,
    );
    return () => window.removeEventListener('focus', refreshState);
  }, [refreshState]);

  useEffect(
    () =>
      onEvent('agent.updated', ({ sessionId: changed }) => {
        request('agent.listSessions').then(setSessions, () => undefined);
        if (changed === current.current) void refreshSession(changed);
      }),
    [refreshSession],
  );

  useEffect(
    () =>
      onEvent('agent.delta', (delta) => {
        if (delta.sessionId !== current.current) return;
        if (delta.kind === 'reset') setLive(NOTHING);
        else setLive((l) => ({ ...l, [delta.kind]: l[delta.kind as 'text' | 'note'] + delta.text }));
      }),
    [],
  );

  useEffect(() => {
    setSession(null);
    setLive(NOTHING);
    setError(null);
    itemCount.current = 0;
    if (sessionId) refreshSession(sessionId).catch((e) => setError(message(e)));
  }, [sessionId, refreshSession]);

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [session?.items.length, session?.pending?.kind, session?.change, live]);

  const act = (promise: Promise<unknown>) => {
    setError(null);
    promise.catch((e) => setError(message(e)));
  };

  if (!state) return <div className="agent">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;
  if (state.problem) return <Problem problem={state.problem} error={error} act={act} refresh={refreshState} />;

  const working = session?.status === 'running' || session?.status === 'waiting_user';
  const effort = session?.effort ?? newEffort ?? state.defaultEffort;

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    setError(null);
    const sent = sessionId
      ? request('agent.send', { sessionId, text })
      : request('agent.start', { prompt: text, effort, planFirst }).then(({ sessionId: id }) => setSessionId(id));
    sent.catch((e) => {
      setDraft(text);
      setError(message(e));
    });
  };

  return (
    <div className="agent">
      <header className="agent-head">
        <select value={sessionId ?? ''} onChange={(e) => setSessionId(e.target.value || null)} aria-label="Session">
          <option value="">New session</option>
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        {sessionId && (
          <button className="secondary" onClick={() => setSessionId(null)}>
            New
          </button>
        )}
      </header>

      <div className="agent-chat">
        {!sessionId && <p className="muted">Ask for a change. The agent works on a copy of your project, and nothing touches your files until you apply it.</p>}
        {session?.items.map((item, i) => <Item key={i} item={item} />)}
        {live.note && <p className="agent-note">{live.note}</p>}
        {live.text && <div className="agent-reply">{live.text}</div>}
        {session?.queued.map((text, i) => (
          <div key={i} className="agent-user queued" title="Will be read at the next step">
            {text}
          </div>
        ))}
        {session?.status === 'running' && !live.text && <p className="muted">Working…</p>}
        {session?.status === 'stopped' && <p className="muted">Stopped.</p>}
        {session?.error && <p className="error">{session.error}</p>}
        {session?.plan && <Plan key={session.id} sessionId={session.id} plan={session.plan} waiting={session.pending?.kind === 'plan' || !working} act={act} />}
        {session?.pending && session.pending.kind !== 'plan' && <Pending session={session} pending={session.pending} act={act} />}
        {session?.change && <Change key={session.change.id} change={session.change} working={working} act={act} />}
        <div ref={end} />
      </div>

      <footer className="agent-compose">
        {error && <p className="error">{error}</p>}
        <textarea
          rows={3}
          value={draft}
          placeholder={
            session?.pending?.kind === 'plan'
              ? 'Or say what to change about the plan…'
              : working
                ? 'Add something while it works…'
                : sessionId
                  ? 'Reply…'
                  : 'What should change?'
          }
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="agent-controls">
          {!sessionId && (
            <label className="check" title="The agent shows you a plan before it changes anything">
              <input type="checkbox" checked={planFirst} onChange={(e) => setPlanFirst(e.target.checked)} />
              Plan first
            </label>
          )}
          {session?.mode === 'plan' && <span className="agent-mode" title="The agent can read but not change anything">Planning</span>}
          <label className="muted">
            Effort{' '}
            <select
              value={effort}
              onChange={(e) => {
                const value = e.target.value as AgentEffort;
                if (sessionId) act(request('agent.setEffort', { sessionId, effort: value }));
                else setNewEffort(value);
              }}
            >
              {EFFORTS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          {session && (
            <span className="muted" title="Spent in this session, out of its budget">
              {dollars(session.costUsd)} of {dollars(session.budgetUsd)}
            </span>
          )}
          <span className="agent-spacer" />
          {working && sessionId && (
            <button className="secondary" onClick={() => act(request('agent.stop', { sessionId }))}>
              Stop
            </button>
          )}
          <button onClick={send} disabled={!draft.trim()}>
            Send
          </button>
        </div>
      </footer>
    </div>
  );
}

type Act = (promise: Promise<unknown>) => void;

function Item({ item }: { item: AgentItem }) {
  switch (item.kind) {
    case 'user':
      return <div className="agent-user">{item.text}</div>;
    case 'assistant':
      return <div className="agent-reply">{item.text}</div>;
    case 'note':
      return <p className="agent-note">{item.text}</p>;
    case 'tool':
      return (
        <details className={`agent-tool ${item.status}`}>
          <summary>
            <span className="agent-tool-title">{item.title}</span>
            {item.status !== 'ok' && <span className="agent-tool-status">{item.status === 'running' ? '…' : item.status.replace(/_/g, ' ')}</span>}
          </summary>
          {item.preview && <pre>{item.preview}</pre>}
        </details>
      );
  }
}

const STEP_MARK: Record<PlanStepStatus, string> = { pending: '', in_progress: '…', done: '✓', skipped: '–' };

/** The latest plan: proposed (with Approve) or approved (with each step's progress). */
function Plan({ sessionId, plan, waiting, act }: { sessionId: string; plan: AgentPlan; waiting: boolean; act: Act }) {
  const show = (step: number | null) => act(request('plan.showOnMap', { sessionId, step }));
  return (
    <div className="agent-card agent-plan">
      <strong>{plan.approved ? 'Plan' : 'Proposed plan'}</strong>
      <p>{plan.summary}</p>
      <ol>
        {plan.steps.map((s, i) => (
          <li key={i} className={s.status}>
            <button className="agent-step" onClick={() => show(i + 1)} title="Show this step on the map">
              <span className="fm-plan-badge">{i + 1}</span>
              <span className="agent-step-title">{s.title}</span>
              <span className="agent-step-mark" title={s.status.replace('_', ' ')}>
                {STEP_MARK[s.status]}
              </span>
            </button>
            <div className="muted">{s.description}</div>
            {s.boxes.length > 0 && <div className="agent-step-boxes">{s.boxes.map((b) => (b.nodeId ? b.name : `${b.name} (new)`)).join(', ')}</div>}
            {s.note && <div className="agent-note">{s.note}</div>}
          </li>
        ))}
      </ol>
      <div className="agent-buttons">
        {!plan.approved && (
          <button disabled={!waiting} onClick={() => act(request('agent.approvePlan', { sessionId }))}>
            Approve plan
          </button>
        )}
        <button className="secondary" onClick={() => show(null)}>
          Show on map
        </button>
      </div>
    </div>
  );
}

function Pending({ session, pending, act }: { session: AgentSessionView; pending: Exclude<AgentPending, { kind: 'plan' }>; act: Act }) {
  const sessionId = session.id;
  if (pending.kind === 'permission') {
    const answer = (value: 'once' | 'always' | 'deny') => act(request('agent.answerPermission', { toolCallId: pending.toolCallId, answer: value }));
    return (
      <div className="agent-card" role="alert">
        <strong>Run this command?</strong>
        <pre>{pending.command}</pre>
        <p className="muted">It {pending.reason}.</p>
        <div className="agent-buttons">
          <button onClick={() => answer('once')}>Allow once</button>
          {pending.canRemember && (
            <button className="secondary" onClick={() => answer('always')} title={`Won't ask again for: ${pending.prefixes.join(', ')}`}>
              Always allow in this project
            </button>
          )}
          <button className="secondary" onClick={() => answer('deny')}>
            Deny
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="agent-card" role="alert">
      <strong>
        {pending.kind === 'budget'
          ? `This session has spent ${dollars(pending.spentUsd)} of its ${dollars(pending.budgetUsd)} budget.`
          : `The agent has taken ${pending.turns} steps without hearing from you.`}
      </strong>
      <div className="agent-buttons">
        <button onClick={() => act(request('agent.continue', { sessionId }))}>
          {pending.kind === 'budget' ? `Continue for another ${dollars(pending.addUsd)}` : 'Continue'}
        </button>
        <button className="secondary" onClick={() => act(request('agent.stop', { sessionId }))}>
          Stop
        </button>
      </div>
    </div>
  );
}

function Change({ change, working, act }: { change: AgentChangeView; working: boolean; act: Act }) {
  const [conflicts, setConflicts] = useState<string[] | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const apply = (allowConflicts: boolean) =>
    act(
      request('change.apply', { changeId: change.id, allowConflicts }).then((r) => setConflicts(r.status === 'conflicts' ? r.conflicts : null)),
    );
  return (
    <div className="agent-card">
      <strong>
        {change.files.length} {change.files.length === 1 ? 'file' : 'files'} changed <span className="agent-added">+{change.linesAdded}</span>{' '}
        <span className="agent-removed">−{change.linesRemoved}</span>
      </strong>
      <ul className="agent-files">
        {change.files.map((f) => (
          <li key={f.path}>
            <button className="link" title="See what changed" onClick={() => act(request('change.openDiff', { changeId: change.id, path: f.path }))}>
              {f.path}
            </button>
            {f.status !== 'modified' && <span className="muted"> ({f.status === 'added' ? 'new' : 'deleted'})</span>}
          </li>
        ))}
      </ul>
      {change.mapSummary && <p className="muted">On the map: {change.mapSummary}</p>}
      <div className="agent-buttons">
        {change.mapSummary && (
          <button className="secondary" onClick={() => act(request('change.showOnMap', { changeId: change.id }))}>
            Show on map
          </button>
        )}
        <button
          className="secondary"
          title="A terminal in the copy with the change in it, to run or test it before applying"
          onClick={() => act(request('change.openTerminal', { changeId: change.id }))}
        >
          Open terminal
        </button>
      </div>
      {conflicts ? (
        <>
          <p>You changed these too, in the same places: {conflicts.join(', ')}</p>
          <div className="agent-buttons">
            <button onClick={() => apply(true)} disabled={working}>
              Apply with conflict markers
            </button>
            <button className="secondary" onClick={() => setConflicts(null)}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <div className="agent-buttons">
          <button onClick={() => apply(false)} disabled={working} title="Copies the change onto your files, uncommitted">
            Apply
          </button>
          <button
            className="secondary"
            disabled={working}
            onClick={() => (confirmDiscard ? act(request('change.discard', { changeId: change.id })) : setConfirmDiscard(true))}
            onBlur={() => setConfirmDiscard(false)}
          >
            {confirmDiscard ? 'Click again to discard' : 'Discard'}
          </button>
        </div>
      )}
    </div>
  );
}

function Problem({ problem, error, act, refresh }: { problem: NonNullable<AgentState['problem']>; error: string | null; act: Act; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="agent agent-problem">
      {problem === 'no_workspace' && <p>Open a folder to use the agent.</p>}
      {problem === 'no_api_key' && (
        <>
          <p>The agent needs an Anthropic API key.</p>
          <button onClick={() => act(request('agent.openSetup'))}>Add API key</button>
        </>
      )}
      {(problem === 'no_repository' || problem === 'no_commits') && (
        <>
          <p>
            {problem === 'no_repository' ? "This folder isn't a git repository." : 'This repository has no commits yet.'} The agent needs one, so it can
            work on a copy and show you what changed.
          </p>
          <p className="muted">This commits every file that .gitignore doesn't leave out. Check that it covers secrets and dependency folders first.</p>
          <button
            disabled={busy}
            onClick={() => {
              setBusy(true);
              act(request('agent.setUpGit').then(refresh).finally(() => setBusy(false)));
            }}
          >
            Set up git and commit
          </button>
        </>
      )}
      <button className="link" onClick={refresh}>
        Check again
      </button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
