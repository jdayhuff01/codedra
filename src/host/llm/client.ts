// LLMClient (spec §4): the one place FlowMap calls Claude. Sets the request shape for the current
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
  | 'describe_screen';
export type Effort = 'low' | 'medium' | 'high';

/** Sends one request. Swapped for a fake in tests, and for the gateway in Phase 2. */
export type Transport = (params: MessageCreateParamsNonStreaming, options: { signal?: AbortSignal }) => Promise<BetaMessage>;

export interface LlmCallRecord {
  purpose: LlmPurpose;
  targetId: string | null;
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
}

/** The model declined the request (stop_reason "refusal"), even after the server-side fallback. */
export class LlmRefusalError extends Error {}
/** The reply hit max_tokens, so structured output can't be trusted. */
export class LlmTruncatedError extends Error {}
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

// Server-side refusal fallback: on a policy decline the API re-runs the request on a fallback model
// chosen by refusal category. Models without fallback support run the request on their own.
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export class LlmClient {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly transport: Transport,
    private readonly onCall: (record: LlmCallRecord) => void,
    private readonly concurrency = 4,
  ) {}

  /** A transport that calls the Anthropic API with the user's key. */
  static anthropicTransport(apiKey: string): Transport {
    const client = new Anthropic({ apiKey, maxRetries: 4, timeout: 5 * 60_000 });
    return (params, options) => client.beta.messages.create(params, { signal: options.signal });
  }

  async request(req: LlmRequest, outputSchema?: Record<string, unknown>): Promise<BetaMessage> {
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
      betas: [FALLBACK_BETA],
      fallbacks: 'default',
    };
    let message: BetaMessage | null = null;
    let error: unknown = null;
    try {
      message = await this.transport(params, { signal: req.signal });
      return message;
    } catch (err) {
      error = err;
      throw this.classify(err, req.signal);
    } finally {
      this.release();
      const usage = usageOf(message);
      const model = message?.model ?? req.model;
      this.onCall({
        purpose: req.purpose,
        targetId: req.targetId ?? null,
        model,
        usage,
        costUsd: costUsd(model, usage),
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
    if (err instanceof Anthropic.AuthenticationError) return new LlmFatalError('The Anthropic API key was rejected. Check it in FlowMap: Set Anthropic API Key.');
    if (err instanceof Anthropic.PermissionDeniedError) return new LlmFatalError(`This API key can't use the model: ${err.message}`);
    if (err instanceof Anthropic.NotFoundError) return new LlmFatalError(`Model not found: ${err.message}`);
    if (err instanceof Anthropic.BadRequestError && /credit balance/i.test(err.message)) {
      return new LlmFatalError('The Anthropic account is out of credit.');
    }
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

function usageOf(message: BetaMessage | null): TokenUsage {
  const u = message?.usage;
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
  };
}

function errorText(err: unknown): string {
  if (err instanceof Anthropic.APIError) return `${err.status ?? ''} ${err.message}`.trim();
  return err instanceof Error ? err.message : String(err);
}
