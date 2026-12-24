/**
 * Agent registry: selection, retry and fallback (spec sections 6 and 17).
 *
 * The router picks a model; this picks the adapter that runs it, and handles
 * the two recovery behaviours that belong at the transport level: retry, the
 * same adapter again for transient-looking failures, bounded and with backoff;
 * and fallback, a different adapter when this one cannot run at all.
 *
 * Neither is escalation, which changes the model because the model was not good
 * enough. Retry and fallback never change the model and never conclude anything
 * about it -- a provider outage says nothing about a model's ability -- so
 * these paths classify failures as `PROVIDER_FAILURE` or `ENVIRONMENT_FAILURE`,
 * never `MODEL_WEAKNESS` (section 22).
 */

import type {
  AgentAdapter,
  AgentEvent,
  AgentExecutionRequest,
  AgentResult,
  AgentSession,
} from '../core/types/agent.js';
import { isAborted } from '../core/ports.js';
import type { FailureType } from '../core/types/failure.js';
import type { ModelSpec } from '../core/types/model.js';
import { verificationFor, type VerificationStatus } from './verification.js';

/** Thrown when the registry is asked for something impossible. */
export class AdapterRegistryError extends Error {
  override readonly name = 'AdapterRegistryError';
}

/** Why an adapter was not chosen. */
export interface AdapterRejection {
  readonly adapterId: string;
  readonly reason: string;
}

/** The outcome of choosing an adapter. */
export interface AdapterSelection {
  readonly adapter: AgentAdapter | null;
  readonly rejected: readonly AdapterRejection[];
}

/** Failure classifications worth retrying on the same adapter. */
const RETRYABLE: ReadonlySet<FailureType> = new Set<FailureType>([
  'PROVIDER_FAILURE',
  'ENVIRONMENT_FAILURE',
  'TOOL_FAILURE',
  'FLAKY_TEST',
]);

/** Retry behaviour. */
export interface RetryPolicy {
  /** Total attempts including the first. */
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly backoffMultiplier: number;
  readonly maxDelayMs: number;
}

/** A conservative default: one retry, briefly delayed. */
export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 2,
  initialDelayMs: 250,
  backoffMultiplier: 2,
  maxDelayMs: 5_000,
};

/** One attempt made while executing. */
export interface AttemptRecord {
  readonly adapterId: string;
  readonly attempt: number;
  readonly result: AgentResult;
}

/** The outcome of executing through the registry. */
export interface ExecutionOutcome {
  readonly result: AgentResult;
  /** The adapter that produced the final result, if any ran. */
  readonly adapterId: string | null;
  /** Every attempt made, including the ones that failed. */
  readonly attempts: readonly AttemptRecord[];
  /** Adapters skipped before execution, with reasons. */
  readonly rejected: readonly AdapterRejection[];
}

/** Options for {@link AgentRegistry.execute}. */
export interface ExecuteOptions {
  readonly retry?: RetryPolicy | undefined;
  /** Try other adapters when the preferred one cannot run. Defaults to true. */
  readonly allowFallback?: boolean | undefined;
  /** Prefer this adapter, if it can handle the request. */
  readonly preferredAdapterId?: string | undefined;
  /** Sleep function, injected so retry tests do not actually wait. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /**
   * Called for every normalised event as it arrives.
   *
   * Without this the event stream is consumed and discarded, which silently
   * disables the execution monitor: struggle detection and much of the failure
   * taxonomy are built on these events, and a run with none looks identical to
   * a run that did nothing.
   */
  readonly onEvent?: ((event: AgentEvent) => void) | undefined;
  /** Cancels the running session when aborted, and starts no further attempt. */
  readonly signal?: AbortSignal | undefined;
}

/** Registry of agent adapters. */
export class AgentRegistry {
  readonly #adapters = new Map<string, AgentAdapter>();

  constructor(adapters: readonly AgentAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  get size(): number {
    return this.#adapters.size;
  }

  /** Add an adapter. Refuses to silently replace one. */
  register(adapter: AgentAdapter): void {
    if (this.#adapters.has(adapter.id)) {
      throw new AdapterRegistryError(
        `Adapter "${adapter.id}" is already registered. Use upsert() to replace it.`,
      );
    }
    this.#adapters.set(adapter.id, adapter);
  }

  /** Add an adapter, replacing any existing one with the same id. */
  upsert(adapter: AgentAdapter): void {
    this.#adapters.set(adapter.id, adapter);
  }

  remove(id: string): boolean {
    return this.#adapters.delete(id);
  }

  has(id: string): boolean {
    return this.#adapters.has(id);
  }

  get(id: string): AgentAdapter | undefined {
    return this.#adapters.get(id);
  }

  /** All adapters, ordered by id for deterministic selection. */
  list(): AgentAdapter[] {
    return [...this.#adapters.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** What is known about an adapter actually working (spec section 2, rule 20). */
  verificationStatus(id: string): VerificationStatus {
    return verificationFor(id)?.status ?? 'unverified';
  }

  /**
   * Choose an adapter for a request.
   *
   * A preferred adapter wins if it can handle the request and is available.
   * Otherwise adapters are tried in id order, and every rejection is recorded
   * so the caller can explain what happened.
   *
   * `allowFallback: false` restricts selection to the preferred adapter. It only
   * means something relative to a preference, so with no `preferredAdapterId`
   * there is nothing to fall back *from* and every adapter stays in play.
   */
  async select(
    request: AgentExecutionRequest,
    options: {
      preferredAdapterId?: string | undefined;
      allowFallback?: boolean | undefined;
      /**
       * The model to be run, when the caller knows it.
       *
       * Selection without it can only ask "can this adapter do this kind of
       * work", never "can it reach this model" -- which is how provider
       * fallback could report a different provider while spawning the same CLI
       * against the same account.
       */
      model?: ModelSpec | undefined;
    } = {},
  ): Promise<AdapterSelection> {
    const rejected: AdapterRejection[] = [];
    const allowFallback = options.allowFallback ?? true;
    const restricted = !allowFallback && options.preferredAdapterId !== undefined;

    const ordered = this.#candidateOrder(options.preferredAdapterId, allowFallback);

    if (options.preferredAdapterId !== undefined && !this.has(options.preferredAdapterId)) {
      rejected.push({
        adapterId: options.preferredAdapterId,
        reason: `no adapter with id "${options.preferredAdapterId}" is registered`,
      });
    }

    // Without this the caller is told only that one adapter was unavailable,
    // and not that others existed but were deliberately excluded.
    const note = (reason: string): string =>
      restricted ? `${reason} (fallback to another adapter was disabled)` : reason;

    for (const adapter of ordered) {
      const decision = adapter.canHandle(request, options.model);
      if (!decision.supported) {
        rejected.push({
          adapterId: adapter.id,
          reason: note(decision.reason ?? 'cannot handle this request'),
        });
        continue;
      }

      const status = await adapter.getStatus();
      if (!status.available) {
        rejected.push({
          adapterId: adapter.id,
          reason: note(status.detail ?? 'not available'),
        });
        continue;
      }

      return { adapter, rejected };
    }

    return { adapter: null, rejected };
  }

  /**
   * Execute a request, retrying transient failures and falling back when an
   * adapter cannot run at all.
   */
  async execute(
    request: AgentExecutionRequest,
    model: ModelSpec,
    options: ExecuteOptions = {},
  ): Promise<ExecutionOutcome> {
    const retry = options.retry ?? DEFAULT_RETRY;
    const sleep = options.sleep ?? defaultSleep;
    const allowFallback = options.allowFallback ?? true;

    const selection = await this.select(request, {
      ...(options.preferredAdapterId === undefined
        ? {}
        : { preferredAdapterId: options.preferredAdapterId }),
      allowFallback,
      model,
    });

    if (selection.adapter === null) {
      return {
        result: {
          status: 'failed',
          changedFiles: [],
          // No adapter could run: an environment problem, never the model's fault.
          failureType: 'ENVIRONMENT_FAILURE',
          errorSummary: describeNoAdapter(selection.rejected),
        },
        adapterId: null,
        attempts: [],
        rejected: selection.rejected,
      };
    }

    const adapter = selection.adapter;
    const attempts: AttemptRecord[] = [];
    const { signal } = options;
    // Choosing an adapter asks each one for its version, which takes long
    // enough to be interrupted. Nothing has started, so nothing has to stop.
    if (isAborted(signal)) {
      return { result: CANCELLED, adapterId: null, attempts, rejected: selection.rejected };
    }

    let delay = retry.initialDelayMs;

    for (let attempt = 1; attempt <= Math.max(1, retry.maxAttempts); attempt += 1) {
      const result = await runOnce(adapter, request, model, options.onEvent, signal);
      attempts.push({ adapterId: adapter.id, attempt, result });

      if (result.status === 'completed' || result.status === 'cancelled') {
        return { result, adapterId: adapter.id, attempts, rejected: selection.rejected };
      }

      const retryable =
        result.failureType !== undefined &&
        RETRYABLE.has(result.failureType) &&
        attempt < retry.maxAttempts;

      if (!retryable) {
        return { result, adapterId: adapter.id, attempts, rejected: selection.rejected };
      }

      await unlessAborted(sleep(delay), signal);
      // Retrying is starting the agent again, which is what was just refused.
      if (isAborted(signal)) {
        return {
          result: { ...result, ...CANCELLED, changedFiles: result.changedFiles },
          adapterId: adapter.id,
          attempts,
          rejected: selection.rejected,
        };
      }
      delay = Math.min(retry.maxDelayMs, delay * retry.backoffMultiplier);
    }

    const last = attempts[attempts.length - 1];
    return {
      result: last?.result ?? {
        status: 'failed',
        changedFiles: [],
        failureType: 'UNKNOWN',
        errorSummary: 'no attempt produced a result',
      },
      adapterId: adapter.id,
      attempts,
      rejected: selection.rejected,
    };
  }

  /**
   * Preferred adapter first, then the rest in deterministic id order.
   *
   * With `allowFallback: false` the rest are omitted entirely -- including when
   * the preferred id is not registered at all, where returning every adapter
   * would let a typo run the request somewhere the caller never named.
   */
  #candidateOrder(preferredAdapterId: string | undefined, allowFallback: boolean): AgentAdapter[] {
    const all = this.list();
    if (preferredAdapterId === undefined) return all;

    const preferred = this.#adapters.get(preferredAdapterId);
    if (preferred === undefined) return allowFallback ? all : [];
    if (!allowFallback) return [preferred];

    return [preferred, ...all.filter((adapter) => adapter.id !== preferredAdapterId)];
  }
}

/** Run one attempt, converting a thrown error into a classified result. */
async function runOnce(
  adapter: AgentAdapter,
  request: AgentExecutionRequest,
  model: ModelSpec,
  onEvent?: (event: AgentEvent) => void,
  signal?: AbortSignal,
): Promise<AgentResult> {
  let release = (): void => undefined;
  try {
    const session = await adapter.execute(request, model);

    if (signal !== undefined) {
      const cancel = (): void => {
        // An adapter that cannot cancel must not turn into an unhandled
        // rejection; the run still ends when its session does.
        adapter.cancel(session.id).catch(() => undefined);
      };
      signal.addEventListener('abort', cancel, { once: true });
      release = () => {
        signal.removeEventListener('abort', cancel);
      };
      // Aborted while the session was being created, before there was anything
      // to listen with.
      if (signal.aborted) cancel();
    }

    if (onEvent === undefined) return await session.result;

    // Drain the stream alongside the result rather than before it. Awaiting the
    // events first would deadlock against an adapter that only settles its
    // result once the consumer has finished, and awaiting the result first
    // would lose every event.
    const drained = (async () => {
      for await (const event of session.events) onEvent(event);
    })().catch(() => {
      // A stream that fails mid-run must not mask the result, which carries
      // the adapter's own account of what went wrong.
    });

    const [result] = await Promise.all([session.result, drained]);
    return result;
  } catch (error) {
    return {
      status: 'failed',
      changedFiles: [],
      // The adapter threw rather than reporting: a transport problem.
      failureType: 'PROVIDER_FAILURE',
      errorSummary: error instanceof Error ? error.message : String(error),
    };
  } finally {
    release();
  }
}

const CANCELLED: AgentResult = {
  status: 'cancelled',
  changedFiles: [],
  failureType: 'USER_CANCELLED',
  errorSummary: 'the run was cancelled',
};

/** Wait for `work`, or for the signal, whichever comes first. */
async function unlessAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return work;
  if (signal.aborted) return;
  let stop = (): void => undefined;
  const aborted = new Promise<void>((resolve) => {
    stop = resolve;
    signal.addEventListener('abort', stop, { once: true });
  });
  await Promise.race([work, aborted]);
  signal.removeEventListener('abort', stop);
}

function describeNoAdapter(rejected: readonly AdapterRejection[]): string {
  if (rejected.length === 0) return 'no agent adapters are registered';
  const details = rejected.map((entry) => `${entry.adapterId}: ${entry.reason}`).join('; ');
  return `no agent adapter could run this request — ${details}`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Re-exported so callers can build a session type without importing core directly. */
export type { AgentSession };
