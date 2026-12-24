/**
 * Running a task end to end (spec sections 17, 22, 27 and 31).
 *
 * Types for the piece that joins the pipeline together -- adapters, execution
 * monitor, failure taxonomy, escalation graph, outcome model, telemetry store
 * and learning engine were each built separately.
 *
 * The executor is a port because `src/core` may not import `src/adapters`,
 * which an architectural test enforces. That is what stops the orchestrator
 * knowing which coding agent is running, and lets the whole pipeline be driven
 * by a scripted executor with no process spawned.
 */

import type { AgentEvent, AgentExecutionRequest, AgentResult, TokenUsage } from './agent.js';
import type { AttributionReport, BaselineMode } from './execution.js';
import type { FailureType } from './failure.js';
import type { RoutingFeatures } from './features.js';
import type { ModelSpec } from './model.js';
import type { ContextHandoff, EscalationAction, EscalationLimit } from './escalation.js';
import type { RoutingDecision, RoutingPolicy } from './routing.js';
import type { LearningRecord } from './learning.js';
import type { AttributableEvidence, TaskOutcome, TaskSuccessScore } from './outcome.js';

/** What an executor reports back about one execution. */
/**
 * Token usage across every execution made for one attempt.
 *
 * An adapter may run the agent more than once for a single attempt -- the
 * registry retries provider, environment, tool and flaky failures -- and each
 * execution spends real tokens. Only the last result was ever forwarded, so
 * every retried attempt was billed for a fraction of what it cost.
 *
 * `reported` is carried beside `totals` because a partial sum and a complete
 * one are different facts. An execution that reported nothing contributes
 * nothing: it is never counted as zero tokens, which would price a real call as
 * free.
 */
export interface AggregatedUsage {
  /** Summed over the executions that reported usage. Null when none did. */
  readonly totals: TokenUsage | null;
  /** Executions actually run, including retries. */
  readonly executions: number;
  /** How many of those reported their usage. */
  readonly reported: number;
}

/** Whether a usage total covers every execution it is attributed to. */
export function usageIsComplete(usage: AggregatedUsage): boolean {
  return usage.executions > 0 && usage.reported === usage.executions;
}

export interface ExecutorOutcome {
  readonly result: AgentResult;
  /** The adapter that produced the result, or `null` if none could run. */
  readonly adapterId: string | null;
  /**
   * Normalised events observed during the run.
   *
   * Required rather than optional: the execution monitor's whole job is to
   * watch these, and an executor that discards them silently disables struggle
   * detection and half the failure taxonomy.
   */
  readonly events: readonly AgentEvent[];
  /** Adapter-level attempts, including retries and fallbacks. */
  readonly adapterAttempts: number;
  /**
   * Whether *any* execution reported changing the workspace.
   *
   * `result.changedFiles` describes only the execution that produced the
   * result, so an execution that edited files and then failed, followed by a
   * retry that completed having changed nothing, reports an untouched
   * workspace. Validation is planned from that count, and a plan of no checks
   * runs nothing -- so the edits escape unvalidated entirely.
   *
   * Absent means the executor does not track it; callers fall back to the
   * result's own count rather than assuming either way.
   */
  readonly touchedWorkspace?: boolean | undefined;
  /**
   * Usage across every execution, not just the one that produced `result`.
   *
   * Absent means the executor does not track it; callers must then fall back to
   * `result.usage` rather than assuming nothing was spent.
   */
  readonly usage?: AggregatedUsage | undefined;
}

/**
 * Something that can run a request against a model.
 *
 * Implemented in `src/adapters` over the agent registry, and by scripted fakes
 * in tests. The runner never learns which.
 */
export interface ExecutorPort {
  /**
   * `signal`, once aborted, stops the agent. The outcome is then `cancelled`,
   * and carries whatever was observed up to that point.
   */
  execute(
    request: AgentExecutionRequest,
    model: ModelSpec,
    signal?: AbortSignal,
  ): Promise<ExecutorOutcome>;
}

/** One attempt made while running a task. */
export interface RunAttempt {
  readonly index: number;
  readonly modelId: string;
  readonly tier: ModelSpec['tier'];
  /** True only when the adapter completed and independent validation passed. */
  readonly succeeded: boolean;
  readonly failureType: FailureType | null;
  /** Why it failed, in one line. Redacted. */
  readonly failureReason: string | null;
  /**
   * What the adapter itself said went wrong, before classification.
   *
   * Kept separate from {@link RunAttempt.failureReason}, which is the
   * classifier's conclusion. When classification lands on `UNKNOWN` the
   * conclusion is "could not be identified" by definition, and without this the
   * only account of the failure is discarded -- leaving a failed run with
   * nothing to diagnose it from.
   */
  readonly adapterErrorSummary: string | null;
  /** The pre-execution price projection used to reserve/limit this attempt. */
  readonly estimatedCost: number;
  /**
   * The price of reported token usage, or the estimate when the adapter did
   * not report usage.  `usage` below says which of those two cases applies.
   */
  readonly cost: number;
  /**
   * What this attempt is answerable for, against the state *it* began in.
   *
   * The comparison blame reads. For the first attempt its baseline is the task
   * baseline; afterwards it is the previous attempt's own observation, so an
   * attempt that re-breaks something an earlier one repaired is attributed to
   * the attempt that broke it rather than excused as pre-existing.
   */
  readonly attemptAttribution: AttributionReport;
  /**
   * Each configured acceptance criterion's verdict, in configured order.
   *
   * Position is the identity. The aggregate verdict says whether *all* of them
   * passed, which is the right gate but cannot name the one that did not --
   * and "which criterion is still unsatisfied" is the question an audit of a
   * failed task actually has. Empty when none are configured.
   */
  readonly acceptanceResults: readonly (boolean | null)[];
  /**
   * Where the repository stands against the state the *task* began in.
   *
   * The comparison reporting reads. Net effect so far, which is the question a
   * user asks — and which can legitimately disagree with the one above: a suite
   * that was red at the start and is red now is unchanged for the task while
   * being this attempt's regression, if an earlier attempt had fixed it.
   */
  readonly taskAttribution: AttributionReport;
  /** Reported token usage. Null is unknown, never a synthetic zero. */
  readonly usage: TokenUsage | null;
  /**
   * Whether `usage` covers every execution this attempt paid for.
   *
   * `null` when no usage was reported at all. `false` means the adapter ran
   * more than once and only some executions reported, so the total is a floor
   * rather than a measurement -- it must not be reconciled against an estimate
   * as though it were measured.
   */
  readonly usageComplete: boolean | null;
  readonly durationMs: number;
  readonly changedFiles: readonly string[];
  /** Validation checks that failed on this attempt. */
  readonly failedChecks: readonly string[];
  /** True when this attempt was reached by escalating from an earlier one. */
  readonly viaEscalation: boolean;
  /** The briefing this attempt was given, when it was handed one. */
  readonly handoff: ContextHandoff | null;
  /** Which adapter ran it, or null when none could. */
  readonly adapterId: string | null;
  /**
   * Execution shape, from the monitor's own signals.
   *
   * Carried out rather than recomputed: these are counted once while the events
   * stream past, and the events themselves are not retained. A recorder handed
   * only the attempt would otherwise have to write zeros here, which is
   * indistinguishable from a model that used no tools at all.
   */
  readonly toolCalls: number;
  readonly toolFailures: number;
  /** Struggle score in [0, 1], and the part of it attributable to the model. */
  readonly struggleScore: number;
  readonly modelAttributableStruggle: number;
}

/** One escalation step taken while running a task. */
export interface RunEscalation {
  readonly action: EscalationAction;
  readonly fromModelId: string;
  readonly toModelId: string | null;
  readonly failureType: FailureType | null;
  readonly reason: string;
  /** Whether the failure may inform beliefs about the model. */
  readonly modelAttributable: boolean;
  /** Which limit stopped the task, when `action` is `stop`. */
  readonly limitReached: EscalationLimit | null;
}

/** How a run finished. */
export const RUN_OUTCOMES = [
  'succeeded',
  /**
   * The agent finished and nothing contradicted it, but nothing confirmed it
   * either — no validation check produced a verdict.
   *
   * Distinct from `succeeded` on purpose. Before Phase 25 this case *was*
   * `succeeded`, because production configures no validation commands and a
   * report where every check was skipped reads as passing. Every real run was
   * therefore reported as a success on the agent's own word.
   *
   * It is deliberately not a failure: nothing went wrong, so escalating to a
   * more expensive model would spend money on the absence of evidence rather
   * than on evidence of absence.
   */
  'unverified',
  'failed',
  'stopped',
  'cancelled',
  'needs-clarification',
  'no-model',
] as const;

/** How a run finished. */
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** A request to run one task. */
export interface RunRequest {
  /** Correlation id, stable across every attempt and escalation. */
  readonly requestId: string;
  readonly task: string;
  readonly workspaceRoot: string;
  readonly features: RoutingFeatures;
  readonly policy: RoutingPolicy;
  /** A model the user pinned. Honoured, and never explored away from. */
  readonly requestedModelId?: string | undefined;
  /**
   * Permission to execute a decision that knowingly exceeds the request budget.
   *
   * The runner refuses one otherwise. `src/cli/run.ts` already applies
   * `budgets.onExceeded` before it gets here, so in the CLI this is belt and
   * braces — but the runner is a public entry point, and a caller that hands it
   * an over-budget decision should have to say so rather than have the budget
   * quietly not apply.
   */
  readonly allowOverBudget?: boolean | undefined;
  readonly branch?: string | null | undefined;
  /**
   * Stops the run when aborted: the agent, the checks, and any attempt that
   * would have followed. The run still finishes and reports itself, as
   * `cancelled`, so what it spent and changed is recorded rather than lost.
   */
  readonly signal?: AbortSignal | undefined;
  /** Capabilities this request genuinely needs. */
  readonly requiredCapabilities?: AgentExecutionRequest['requiredCapabilities'] | undefined;
  /**
   * A decision already made, to be executed rather than re-derived.
   *
   * When present the runner routes nothing: the model this names is the model
   * that runs. That is what lets a caller print a plan and then execute exactly
   * it. With learning, calibration or exploration in play, routing twice can
   * choose twice, and the record would then describe a decision the run never
   * executed. Absent, the runner routes from `features` and `policy` itself.
   */
  readonly decision?: RoutingDecision | undefined;
}

/** Everything one run produced. */
export interface RunResult {
  readonly requestId: string;
  readonly outcome: RunOutcome;
  /** The initial routing decision. */
  readonly decision: RoutingDecision;
  readonly attempts: readonly RunAttempt[];
  readonly escalations: readonly RunEscalation[];
  /** The model that produced the final result, or `null` if none ran. */
  readonly finalModelId: string | null;
  readonly totalCost: number;
  /**
   * The spending limit and what was actually spent, when the run went past it.
   *
   * `null` when it did not, or when no limit was set. RoutePilot bounds what it
   * *starts*: an attempt is refused when its projection would take the total
   * past the limit, but an agent already running cannot be stopped mid-task, so
   * a single attempt that costs more than projected can still overshoot. That
   * is a property of driving another tool, not something to hide -- so it is
   * reported rather than discovered on an invoice.
   */
  readonly overspend: { readonly limit: number; readonly total: number } | null;
  /**
   * The multi-dimensional score, or `null` when nothing was evaluated.
   *
   * `null` is not zero: a task nobody validated has an unknown result.
   */
  readonly score: TaskSuccessScore | null;
  /**
   * The run as evidence about the model, rather than about the repository.
   *
   * What learning and calibration read. Null when nothing executed. It differs
   * from {@link RunResult.score} exactly where a check was already failing
   * before the attempt began: that failure stays in `score`, because it is what
   * validation observed, and is absent here, because it says nothing about the
   * model.
   */
  readonly attributable: AttributableEvidence | null;
  /**
   * What became of this run's evidence: eligible, attempted, persisted.
   *
   * Null when nothing executed. Computed here rather than at recording time --
   * learning happens before `recordRun`, so a reason derived inside telemetry
   * would be explaining a decision it did not govern.
   */
  readonly learning: LearningRecord | null;
  /**
   * Whether the pre-run state was observed, or deliberately not.
   *
   * Recorded because "nobody looked" has three causes with one effect. Without
   * it, an audit finding unknown attribution cannot tell observation being
   * switched off from commands that could not run.
   */
  readonly baselineMode: BaselineMode;
  /**
   * Net effect on the repository across the whole task.
   *
   * Null when nothing executed. Per-attempt attribution lives on each
   * {@link RunAttempt}; this is the task-level view, and the two are kept apart
   * because an escalation chain can repair and re-break the same check.
   */
  readonly taskAttribution: AttributionReport | null;
  /**
   * The signals the score was computed from.
   *
   * Carried out rather than discarded because they are what section 75 asks to
   * be recorded — the per-dimension validation result, the user signals, the
   * models used. The score alone collapses all of that into one number, and a
   * recorder given only the number would have to invent the rest.
   *
   * `null` when nothing ran — the router declined, or the task needs a
   * question answered first. There are no signals from an execution that never
   * happened, and an empty set of them would read as a clean sweep of failures.
   */
  readonly signals: TaskOutcome | null;
  /** A question for the user, when the outcome is `needs-clarification`. */
  readonly question: string | null;
  /** One-line summary. Redacted. */
  readonly reason: string;
}
