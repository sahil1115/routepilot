/**
 * The executor the task runner drives (spec sections 17 and 20).
 *
 * Implements the core's `ExecutorPort` over the agent registry, so the runner
 * gets retry, adapter fallback and provider substitution without knowing any of
 * them exist.
 *
 * It exists rather than the runner calling the registry because `src/core` may
 * not import `src/adapters` -- an architectural test fails the build if it
 * does. That boundary keeps the orchestrator ignorant of which coding agent is
 * installed, and lets the whole pipeline run under a scripted executor with no
 * process spawned.
 *
 * `AgentRegistry.execute` returns a result and discards the event stream, but
 * the execution monitor needs those events -- struggle detection and much of
 * the failure taxonomy are built on them -- so this collects them as they
 * arrive.
 */

import type { AgentEvent, AgentExecutionRequest, TokenUsage } from '../core/types/agent.js';
import type { ModelSpec } from '../core/types/model.js';
import type { AggregatedUsage, ExecutorOutcome, ExecutorPort } from '../core/types/run.js';
import type { AgentRegistry, AttemptRecord, ExecuteOptions } from './registry.js';

/** Options for {@link RegistryExecutor}. */
export interface RegistryExecutorOptions extends ExecuteOptions {
  /**
   * Cap on retained events per execution.
   *
   * A runaway agent can emit tens of thousands of events, and the monitor only
   * needs enough to characterise the run. Beyond the cap, events are counted
   * but not kept, so memory stays bounded on exactly the runs most likely to
   * misbehave.
   */
  readonly maxRetainedEvents?: number | undefined;
}

/** Default retention cap. Generous enough that a normal run is never truncated. */
export const DEFAULT_MAX_RETAINED_EVENTS = 10_000;

/** Runs a request through the agent registry. */
export class RegistryExecutor implements ExecutorPort {
  readonly #registry: AgentRegistry;
  readonly #options: RegistryExecutorOptions;
  readonly #maxEvents: number;

  constructor(registry: AgentRegistry, options: RegistryExecutorOptions = {}) {
    this.#registry = registry;
    this.#options = options;
    this.#maxEvents = options.maxRetainedEvents ?? DEFAULT_MAX_RETAINED_EVENTS;
  }

  async execute(
    request: AgentExecutionRequest,
    model: ModelSpec,
    signal?: AbortSignal,
  ): Promise<ExecutorOutcome> {
    const events: AgentEvent[] = [];

    const outcome = await this.#registry.execute(request, model, {
      ...this.#options,
      ...(signal === undefined ? {} : { signal }),
      onEvent: (event) => {
        if (events.length < this.#maxEvents) events.push(event);
      },
    });

    return {
      result: outcome.result,
      adapterId: outcome.adapterId,
      events,
      adapterAttempts: outcome.attempts.length,
      // Every execution, not just the one that produced `result`. The registry
      // re-runs the agent on provider, environment, tool and flaky failures,
      // and each of those spent real tokens; forwarding only the last made a
      // retried attempt look as cheap as a first-time success.
      //
      // `result.changedFiles` is deliberately *not* unioned across executions.
      // It is the adapter's own account of where the workspace ended up, and a
      // union would assert files a later execution may have reverted. The
      // limitation is that an abandoned execution's edits go unnamed here --
      // validation still runs against the real workspace, so damage is
      // detected either way; only the attribution of *which* files is narrower.
      usage: aggregateUsage(outcome.attempts),
      // Any execution, not only the last. An abandoned execution's edits are
      // still in the workspace, and validation must be planned as though the
      // workspace was touched -- otherwise a retry that changed nothing hides
      // them from every check.
      touchedWorkspace: outcome.attempts.some((attempt) => attempt.result.changedFiles.length > 0),
    };
  }
}

/**
 * Sum what was reported, and say how much of it was.
 *
 * An execution that reported no usage contributes nothing and is *not* treated
 * as zero tokens -- that would price a real call as free. The counts let a
 * caller tell a complete measurement from a floor.
 */
function aggregateUsage(attempts: readonly AttemptRecord[]): AggregatedUsage {
  let reported = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let reportedCost: number | undefined;

  for (const attempt of attempts) {
    const usage = attempt.result.usage;
    if (usage === undefined) continue;

    reported += 1;
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    // Each is kept only when something actually reported it, so an absent
    // figure stays absent rather than becoming a reported zero. Reads and
    // writes accumulate separately: they are billed at different rates.
    if (usage.cacheReadTokens !== undefined) {
      cacheReadTokens = (cacheReadTokens ?? 0) + usage.cacheReadTokens;
    }
    if (usage.cacheWriteTokens !== undefined) {
      cacheWriteTokens = (cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
    }
    if (usage.reportedCost !== undefined) {
      reportedCost = (reportedCost ?? 0) + usage.reportedCost;
    }
  }

  const totals: TokenUsage | null =
    reported === 0
      ? null
      : {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
          ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
          ...(reportedCost === undefined ? {} : { reportedCost }),
        };

  return { totals, executions: attempts.length, reported };
}
