/**
 * Telemetry records and the store interface (spec section 33).
 *
 * The core defines what is recorded and never how. `src/telemetry` implements
 * persistence; nothing in `src/core` knows SQLite exists.
 *
 * What is deliberately **not** in any record type: source code, full model
 * responses, prompts, absolute paths, secrets. Those fields do not exist, so no
 * implementation can accidentally store them. Prompts are represented by their
 * length and a stable hash, which is enough to group repeat requests without
 * retaining what was asked.
 */

import type { FailureType } from './failure.js';
import type { TaskScope } from './features.js';
import type { EscalationAction } from './escalation.js';
import type { ModelTier } from './model.js';
import type { TaskType } from './task.js';

/** A routing request, as recorded. */
export interface RequestRecord {
  readonly requestId: string;
  readonly createdAt: number;
  readonly taskType: TaskType;
  readonly scope: TaskScope;
  /**
   * The prompt is never stored. Its length and a stable hash are, which is
   * enough to notice a repeated request without retaining what it said.
   */
  readonly promptLength: number;
  readonly promptHash: string;
  readonly ambiguity: number;
  readonly risk: number;
  readonly reasoningRequirement: number;
  readonly novelty: number;
  /** Hash of the workspace root, so repositories can be grouped, not located. */
  readonly repositoryHash: string;
  readonly primaryLanguage: string | null;
  readonly fileCount: number;
  readonly isMonorepo: boolean;
  readonly analysisLevel: number;
  readonly contextRequirement: number;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
}

/** A routing decision, as recorded. */
export interface RoutingRecord {
  readonly requestId: string;
  readonly selectedModelId: string | null;
  readonly outcome: string;
  readonly staticTierPrior: ModelTier;
  readonly minimumSuccessProbability: number;
  readonly maxRisk: number;
  readonly requestBudget: number | null;
  readonly currency: string;
  readonly budgetExceeded: boolean;
  readonly candidateCount: number;
  readonly excludedCount: number;
  readonly decidedAt: number;
}

/** One scored candidate from a routing decision. */
export interface CandidateRecord {
  readonly requestId: string;
  readonly modelId: string;
  readonly tier: ModelTier;
  readonly successProbability: number;
  readonly expectedTotalCost: number;
  readonly initialCost: number;
  readonly risk: number;
  readonly estimatedLatencySeconds: number;
  readonly viable: boolean;
  readonly selected: boolean;
  /** Whether the estimate rested on a tier default rather than a declared prior. */
  readonly usedTierDefault: boolean;
}

/**
 * One execution attempt, as recorded.
 *
 * Named distinctly from `AttemptRecord` in `features.ts` (a light history entry
 * for feature extraction) and `ExecutionAttempt` in `escalation.ts` (the
 * in-flight view). This is the persisted row.
 */
export interface ExecutionAttemptRecord {
  readonly requestId: string;
  readonly attemptIndex: number;
  readonly modelId: string;
  readonly providerId: string;
  readonly adapterId: string;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly failureType: FailureType | null;
  /** Redacted, truncated summary. Never a transcript. */
  readonly errorSummary: string | null;
  /** Projection made before this attempt was started. */
  readonly estimatedCost: number;
  /** Actual priced usage when available, otherwise the projection. */
  readonly cost: number;
  /** Whether cost was measured from provider usage or falls back to an estimate. */
  /**
   * Where `cost` came from.
   *
   * `partial-usage` means the adapter ran more than once for this attempt and
   * only some executions reported their tokens, so the figure is a floor rather
   * than a measurement. Cost reconciliation selects `reported-usage` only, so
   * such rows are excluded from calibration instead of quietly widening it.
   */
  readonly costSource: 'reported-usage' | 'partial-usage' | 'estimate';
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Cache reads and writes, separately: they are billed at different rates. */
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  /**
   * What the agent itself said the execution cost, when it says.
   *
   * Stored beside RoutePilot's own figure rather than in place of it. The two
   * disagreeing is what exposes an accounting defect; replacing one with the
   * other would hide exactly that.
   */
  readonly reportedCost: number | null;
  readonly toolCalls: number;
  readonly toolFailures: number;
  readonly filesChanged: number;
  readonly struggleScore: number;
  readonly modelAttributableStruggle: number;
}

/**
 * Per-model comparison of the routing estimate with priced provider usage.
 *
 * Only attempts that actually reported usage contribute. A null correction
 * factor means there is no measured basis for adjusting future estimates.
 */
export interface CostReconciliation {
  readonly modelId: string;
  readonly measuredAttempts: number;
  readonly estimatedCost: number;
  readonly actualCost: number;
  readonly difference: number;
  readonly correctionFactor: number | null;
  /**
   * Mean of the per-attempt `actual / estimated` ratios.
   *
   * Distinct from `correctionFactor`, which is the ratio of the *sums* and so
   * weights expensive attempts more heavily. Calibration wants the mean of the
   * ratios, because that is the quantity a confidence interval is built on.
   */
  readonly meanRatio: number | null;
  /**
   * Sample standard deviation of those ratios, or `null` below two attempts.
   *
   * `null` rather than 0: one measurement has no spread, and reporting zero
   * would claim certainty from a single point.
   */
  readonly ratioStdDev: number | null;
}

/**
 * One normalised execution event, as recorded.
 *
 * Only the shape of what happened: the kind, the tool name, whether it worked,
 * and a workspace-relative path. No summaries, no output, no contents.
 */
export interface EventRecord {
  readonly requestId: string;
  readonly attemptIndex: number;
  readonly sequence: number;
  readonly kind: string;
  readonly timestamp: number;
  readonly tool: string | null;
  readonly ok: boolean | null;
  readonly path: string | null;
}

/** One escalation decision, as recorded. */
export interface EscalationRecord {
  readonly requestId: string;
  readonly sequence: number;
  readonly action: EscalationAction;
  readonly fromModelId: string;
  readonly toModelId: string | null;
  readonly failureType: FailureType | null;
  readonly reason: string;
  readonly limitReached: string | null;
  readonly at: number;
}

/** The final outcome of a task, as recorded. */
export interface OutcomeRecord {
  readonly requestId: string;
  readonly syntaxValid: boolean | null;
  readonly lintPassed: boolean | null;
  readonly buildPassed: boolean | null;
  readonly testsPassed: boolean | null;
  readonly taskCriteriaMet: boolean | null;
  readonly userAccepted: boolean | null;
  readonly userCancelled: boolean;
  readonly userRePrompted: boolean;
  readonly userReverted: boolean;
  readonly manualEditRequired: boolean;
  readonly escalationCount: number;
  readonly modelsUsed: readonly string[];
  readonly totalCost: number;
  readonly currency: string;
  readonly totalLatencyMs: number;
  readonly failureType: FailureType | null;
  /** `null` when nothing was evaluated. Not zero. */
  readonly successScore: number | null;
  readonly evidence: number;
  readonly modelAttributable: boolean;
  readonly recordedAt: number;
}

/** One user signal, as recorded. */
export interface UserSignalRecord {
  readonly requestId: string;
  readonly signal: string;
  readonly at: number;
}

/** Aggregate counts, for `routepilot history` and offline evaluation. */
export interface TelemetryStatistics {
  readonly requests: number;
  readonly attempts: number;
  readonly outcomes: number;
  readonly escalations: number;
  /** Outcomes that may inform beliefs about a model. */
  readonly modelAttributableOutcomes: number;
  readonly totalCost: number;
}

/**
 * The local telemetry store.
 *
 * Every method must be safe to call when telemetry is disabled, and must never
 * throw into the routing path: a broken telemetry store is an inconvenience,
 * not a reason to fail a user's task (spec section 2, rules 16 and 17).
 */
/**
 * Which baseline a comparison was made against.
 *
 * Both are recorded because they answer different questions and can disagree.
 * An attempt that re-breaks a check an earlier attempt repaired is a regression
 * at `attempt` scope and unchanged history at `task` scope, and an audit that
 * kept only one of those would be unable to explain the verdict.
 */
export const COMPARISON_SCOPES = ['task', 'attempt'] as const;

/** Which baseline a comparison was made against. */
export type ComparisonScope = (typeof COMPARISON_SCOPES)[number];

/** One configured acceptance criterion's verdict, by position. */
export interface AcceptanceResultRecord {
  readonly requestId: string;
  readonly attemptIndex: number;
  /** Position in `routing.acceptance`, which is its identity. */
  readonly ordinal: number;
  /** Null means it produced no verdict, never that it failed. */
  readonly passed: boolean | null;
}

/** One check, before and after, as stored. */
export interface AttributionRecord {
  readonly requestId: string;
  readonly attemptIndex: number;
  readonly scope: ComparisonScope;
  readonly check: string;
  /** Verdict before. Null means nothing established it — never "it failed". */
  readonly baseline: boolean | null;
  /** Verdict after. Null means it produced none. */
  readonly after: boolean | null;
  readonly attribution: string;
}

/**
 * What RoutePilot concluded about one run, and why.
 *
 * The row an audit starts from. Its absence and its contents are different
 * facts: no row means the run was never recorded, while a row saying
 * `baselineMode: 'skip'` means observation was switched off, and one saying
 * `baselineObserved: false` means it ran and established nothing. Those three
 * have the same downstream effect — attribution is unknown — and completely
 * different causes.
 */
export interface RunAssessmentRecord {
  readonly requestId: string;
  /** Whether the pre-run state was observed, or deliberately not. */
  readonly baselineMode: string;
  /** Whether any pre-run check produced a verdict. */
  readonly baselineObserved: boolean;
  /** Whether the evidence qualified to train the router, and which rule refused. */
  readonly learningEligibility: string;
  /** Whether a learner existed and an update was offered to it. */
  readonly learningAttempted: boolean;
  /** Whether the store acknowledged the write. Null when nothing was attempted. */
  readonly learningPersisted: boolean | null;
  /**
   * How many attribution rows belong to this run.
   *
   * Recorded so a reader can distinguish a run with nothing to compare from one
   * whose comparisons failed to write. `recordRun` makes those two calls
   * independently, and an empty result looks identical either way.
   */
  readonly attributionRows: number;
  /**
   * Which generation of the attribution rules produced this row.
   *
   * Statistics gathered before attribution existed were trained under rules
   * that blamed models for failures they inherited, and cannot be repaired
   * retrospectively. Stamping the generation is what lets a later reader tell
   * the two apart instead of pooling them and calling the result history.
   */
  readonly assessmentVersion: number;
  readonly recordedAt: number;
}

/** Everything stored about one run's attribution and admission. */
export interface RunAudit {
  readonly assessment: RunAssessmentRecord | null;
  readonly attribution: readonly AttributionRecord[];
  readonly acceptance: readonly AcceptanceResultRecord[];
  /**
   * Whether everything this run should have written is present.
   *
   * False when the assessment is missing, or when fewer attribution rows came
   * back than it says there should be. An audit that cannot say this would
   * report a half-written run as a complete one with nothing to attribute.
   */
  readonly complete: boolean;
}

/**
 * Storage for the attribution audit trail.
 *
 * Separate from {@link TelemetryStore} and consulted optionally, following
 * `PredictionStore`: a caller may hold a plain telemetry store, and recording
 * an audit it cannot hold should be a no-op rather than a crash.
 */
export interface RunAuditStore {
  recordRunAssessment(record: RunAssessmentRecord): void;
  recordAttribution(records: readonly AttributionRecord[]): void;
  recordAcceptanceResults(records: readonly AcceptanceResultRecord[]): void;
  /**
   * Read back everything stored for one run.
   *
   * A partially recorded run is a real state -- `recordRun` makes several
   * independent calls and any of them can fail -- so the pieces are nullable
   * and a reader can see which are missing rather than assuming a whole.
   */
  loadRunAudit(requestId: string): RunAudit;
}

export interface TelemetryStore {
  /** Whether this store actually persists anything. */
  readonly enabled: boolean;

  recordRequest(record: RequestRecord): void;
  recordRouting(record: RoutingRecord, candidates: readonly CandidateRecord[]): void;
  recordAttempt(record: ExecutionAttemptRecord): void;
  recordEvents(records: readonly EventRecord[]): void;
  recordEscalation(record: EscalationRecord): void;
  recordOutcome(record: OutcomeRecord): void;
  recordUserSignal(record: UserSignalRecord): void;

  /** Aggregate counts. */
  statistics(): TelemetryStatistics;
  /** Most recent outcomes, newest first. */
  recentOutcomes(limit: number): readonly OutcomeRecord[];
  /** Most recent routing decisions, newest first. */
  recentRouting(limit: number): readonly RoutingRecord[];
  /** Compare projected spend with priced usage, grouped by model. */
  costReconciliation(): readonly CostReconciliation[];

  close(): void;
}
