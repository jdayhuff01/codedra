// LLMClient (spec §4): the one place Codedra calls Claude. Sets the request shape for the current
// models, limits how many calls run at once, handles refusals and truncation, and logs every call
// (tokens and cost) to llm_calls. In Phase 2 the transport points at our gateway instead.
import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  BetaToolUnion,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { costUsd, type TokenUsage } from './pricing';

export type LlmPurpose =
  | 'brief' | 'gap_fill' | 'describe_node' | 'describe_group' | 'describe_flow' | 'impact_review' | 'group_features'
  | 'describe_screen' | 'agent' | 'agent_title';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh';

/** How long one attempt may take, and how many more to make. Left out, the transport's own limits apply. */
export interface CallLimits {
  timeout?: number;
  maxRetries?: number;
}

/** Sends one request. Swapped for a fake in tests, and for the gateway in Phase 2. */
export type Transport = (params: MessageCreateParamsNonStreaming, options: { signal?: AbortSignal } & CallLimits) => Promise<BetaMessage>;

export interface StreamHandlers {
  /** A piece of the reply as it is written. */
  onText?: (delta: string) => void;
  /** A piece of a progress note the model writes between tool calls. */
  onThinking?: (delta: string) => void;
}

/** Sends one request with streaming and resolves with the finished message. */
export type StreamTransport = (
  params: MessageCreateParamsNonStreaming,
  options: { signal?: AbortSignal } & StreamHandlers,
) => Promise<BetaMessage>;

export interface LlmCallRecord {
  purpose: LlmPurpose;
  targetId: string | null;
  /** The agent session the call belongs to. */
  sessionId?: string | null;
  model: string;
  usage: TokenUsage;
  costUsd: number;
  latencyMs: number;
  status: 'ok' | 'error' | 'cancelled';
  error: string | null;
}

export interface LlmRequest {
  purpose: LlmPurpose;
  targetId?: string | null;
  model: string;
  /** Stable instructions first, then the cached part (e.g. the app brief). The last block is cached. */
  system: string[];
  messages: BetaMessageParam[];
  tools?: BetaToolUnion[];
  maxTokens: number;
  effort: Effort;
  signal?: AbortSignal;
  /** Also cache the conversation so far (agent loops, where each turn resends the previous ones). */
  cacheConversation?: boolean;
  sessionId?: string | null;
  /** Let the API summarize earlier context when the conversation gets large (server-side compaction). */
  compaction?: boolean;
  /** Return the model's notes between tool calls instead of empty thinking blocks. Not every model has this. */
  progressUpdates?: boolean;
  /** The conversation may hold effort changes (system messages with `output_config`). */
  effortChanges?: boolean;
}

/** The model declined the request (stop_reason "refusal"), even after the server-side fallback. */
export class LlmRefusalError extends Error {}
/** The reply hit max_tokens, so structured output can't be trusted. */
export class LlmTruncatedError extends Error {}
/** The stream couldn't be put back together (e.g. a tool input that isn't JSON). Asking again usually works. */
export class LlmBadStreamError extends Error {}
/**
 * A problem that will fail every call (bad key, no access to the model, no credit): the scan stops
 * instead of failing hundreds of calls one by one.
 */
export class LlmFatalError extends Error {}
export class LlmCancelledError extends Error {
  constructor() {
    super('Cancelled');
  }
}

// Descriptions are small calls that answer in seconds, so a silent one is given up on quickly. The others
// (the brief, gap fill, grouping) can rightly take minutes.
const SHORT: CallLimits = { timeout: 60_000, maxRetries: 2 };
const LONGER: CallLimits = { timeout: 120_000, maxRetries: 2 };
const LIMITS: Partial<Record<LlmPurpose, CallLimits>> = {
  describe_node: SHORT,
  describe_flow: SHORT,
  describe_screen: SHORT,
  describe_group: LONGER,
  impact_review: LONGER,
};

// Server-side refusal fallback: on a policy decline the API re-runs the request on a fallback model
// chosen by refusal category. Models without fallback support run the request on their own.
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const COMPACTION_BETA = 'compact-2026-01-12';
const PROGRESS_UPDATES_BETA = 'thinking-display-updates-2026-08-18';
const EFFORT_CHANGE_BETA = 'mid-conversation-output-config-2026-07-01';

export class LlmClient {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly transport: Transport,
    private readonly onCall: (record: LlmCallRecord) => void,
    private readonly concurrency = 4,
    private readonly streamTransport?: StreamTransport,
  ) {}

  /** A transport that calls the Anthropic API with the user's key. */
  static anthropicTransport(apiKey: string, onRetry?: (message: string) => void, send: typeof fetch = fetch): Transport {
    const client = new Anthropic({ apiKey, maxRetries: 4, timeout: 5 * 60_000, fetch: send });
    return (params, { signal, timeout = client.timeout, maxRetries = client.maxRetries }) => {
      // The SDK retries silently. Watching this call's attempts is how the user hears about it.
      let attempt = 0;
      let problem = '';
      const watched: typeof fetch = async (input, init) => {
        if (++attempt > 1) onRetry?.(`${problem}, retrying (${attempt} of ${maxRetries + 1})…`);
        try {
          const response = await send(input, init);
          if (!response.ok) problem = `Anthropic returned an error (${response.status})`;
          return response;
        } catch (err) {
          problem = 'No reply from Anthropic';
          throw err;
        }
      };
      return client.withOptions({ timeout, maxRetries, fetch: watched }).beta.messages.create(params, { signal });
    };
  }

  /** The streaming transport, used by the agent. */
  static anthropicStreamTransport(apiKey: string): StreamTransport {
    const client = new Anthropic({ apiKey, maxRetries: 4, timeout: 10 * 60_000 });
    return (params, options) => {
      const stream = client.beta.messages.stream(params, { signal: options.signal });
      if (options.onText) stream.on('text', options.onText);
      if (options.onThinking) stream.on('thinking', options.onThinking);
      return stream.finalMessage();
    };
  }

  async request(req: LlmRequest, outputSchema?: Record<string, unknown>): Promise<BetaMessage> {
    return this.call(req, outputSchema, (params) => this.transport(params, { signal: req.signal, ...LIMITS[req.purpose] }));
  }

  /** Like `request`, but the reply arrives piece by piece through `handlers`. Resolves with the whole message. */
  async stream(req: LlmRequest, handlers: StreamHandlers = {}): Promise<BetaMessage> {
    const transport = this.streamTransport;
    if (!transport) throw new Error('This client has no streaming transport.');
    return this.call(req, undefined, (params) => transport(params, { signal: req.signal, ...handlers }));
  }

  private async call(
    req: LlmRequest,
    outputSchema: Record<string, unknown> | undefined,
    send: (params: MessageCreateParamsNonStreaming) => Promise<BetaMessage>,
  ): Promise<BetaMessage> {
    await this.acquire(req.signal);
    const started = Date.now();
    const system: BetaTextBlockParam[] = req.system.map((text, i) => ({
      type: 'text',
      text,
      ...(i === req.system.length - 1 ? { cache_control: { type: 'ephemeral' as const } } : {}),
    }));
    const params: MessageCreateParamsNonStreaming = {
      model: req.model,
      max_tokens: req.maxTokens,
      system,
      messages: req.messages,
      // Thinking is adaptive by default on every current model; effort sets how hard it works.
      output_config: { effort: req.effort, ...(outputSchema ? { format: { type: 'json_schema', schema: outputSchema } } : {}) },
      ...(req.tools ? { tools: req.tools } : {}),
      ...(req.cacheConversation ? { cache_control: { type: 'ephemeral' as const } } : {}),
      ...(req.compaction ? { context_management: { edits: [{ type: 'compact_20260112' as const }] } } : {}),
      ...(req.progressUpdates ? { thinking: { type: 'adaptive' as const, display: 'updates' as const } } : {}),
      betas: [
        FALLBACK_BETA,
        ...(req.compaction ? [COMPACTION_BETA] : []),
        ...(req.progressUpdates ? [PROGRESS_UPDATES_BETA] : []),
        ...(req.effortChanges ? [EFFORT_CHANGE_BETA] : []),
      ],
      fallbacks: 'default',
    };
    let message: BetaMessage | null = null;
    let error: unknown = null;
    try {
      message = await send(params);
      return message;
    } catch (err) {
      error = err;
      throw this.classify(err, req.signal);
    } finally {
      this.release();
      const model = message?.model ?? req.model;
      const { usage, cost } = usageAndCost(message, model);
      this.onCall({
        purpose: req.purpose,
        targetId: req.targetId ?? null,
        sessionId: req.sessionId ?? null,
        model,
        usage,
        costUsd: cost,
        latencyMs: Date.now() - started,
        status: error ? (req.signal?.aborted ? 'cancelled' : 'error') : 'ok',
        error: error ? errorText(error) : null,
      });
    }
  }

  /** A request whose reply must match `schema` (structured outputs). Returns the parsed object. */
  async json<T>(req: LlmRequest, schema: Record<string, unknown>): Promise<T> {
    const message = await this.request(req, schema);
    checkStop(message);
    const text = message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new LlmTruncatedError('The reply was not valid JSON.');
    }
  }

  private classify(err: unknown, signal?: AbortSignal): Error {
    if (signal?.aborted || err instanceof Anthropic.APIUserAbortError) return new LlmCancelledError();
    if (err instanceof Anthropic.AuthenticationError) return new LlmFatalError('The Anthropic API key was rejected. Check it in Codedra: Set Anthropic API Key.');
    if (err instanceof Anthropic.PermissionDeniedError) return new LlmFatalError(`This API key can't use the model: ${err.message}`);
    if (err instanceof Anthropic.NotFoundError) return new LlmFatalError(`Model not found: ${err.message}`);
    if (err instanceof Anthropic.BadRequestError && /credit balance/i.test(err.message)) {
      return new LlmFatalError('The Anthropic account is out of credit.');
    }
    // The SDK's own errors (not the API's): the streamed reply couldn't be assembled.
    if (err instanceof Anthropic.AnthropicError && !(err instanceof Anthropic.APIError)) return new LlmBadStreamError(err.message);
    return err instanceof Error ? err : new Error(String(err));
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new LlmCancelledError();
    if (this.active < this.concurrency) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    if (signal?.aborted) {
      this.release();
      throw new LlmCancelledError();
    }
  }

  private release(): void {
    this.active--;
    this.waiting.shift()?.();
  }
}

/** Throws for replies that can't be used: refused, or cut off by max_tokens. */
export function checkStop(message: BetaMessage): void {
  if (message.stop_reason === 'refusal') {
    const category = message.stop_details?.category ?? 'unspecified';
    throw new LlmRefusalError(`The model declined this request (${category}).`);
  }
  if (message.stop_reason === 'max_tokens') throw new LlmTruncatedError('The reply was cut off (max_tokens).');
}

/**
 * Tokens and cost of one request. With compaction or a refusal fallback the API runs more than one pass and
 * lists each in `usage.iterations`; the top-level counts then leave some of them out.
 */
function usageAndCost(message: BetaMessage | null, model: string): { usage: TokenUsage; cost: number } {
  const u = message?.usage;
  const passes = u?.iterations?.length ? u.iterations : u ? [u] : [];
  const total: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let cost = 0;
  for (const pass of passes) {
    const usage: TokenUsage = {
      inputTokens: pass.input_tokens ?? 0,
      outputTokens: pass.output_tokens ?? 0,
      cacheReadTokens: pass.cache_read_input_tokens ?? 0,
      cacheWriteTokens: pass.cache_creation_input_tokens ?? 0,
    };
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
    total.cacheReadTokens += usage.cacheReadTokens;
    total.cacheWriteTokens += usage.cacheWriteTokens;
    cost += costUsd(('model' in pass && pass.model) || model, usage);
  }
  return { usage: total, cost };
}

function errorText(err: unknown): string {
  if (err instanceof Anthropic.APIError) return `${err.status ?? ''} ${err.message}`.trim();
  return err instanceof Error ? err.message : String(err);
}
