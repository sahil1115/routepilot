/**
 * Recording a completed run (spec section 75).
 *
 * Produces the records section 75 requires -- models used, execution path,
 * actual cost, latency, validation result, failure types, escalation, user
 * outcome -- from a real run. The record types already existed; nothing
 * produced them, and the store was written to only by its own tests.
 *
 * Deliberately not recorded: the prompt, the diff, model output, file contents,
 * credentials. A prompt contributes its length and a stable hash, enough to
 * notice the same request twice but not to reconstruct it; a workspace
 * contributes a hash, so repositories can be grouped but not located. Error
 * summaries pass through {@link redactSummary}.
 *
 * That is the privacy contract in `docs/PRIVACY.md`, enforced here because this
 * is the only place a real task reaches the database.
 */

import type { RunResult } from '../core/types/run.js';
import type { RoutingFeatures } from '../core/types/features.js';
import type { PredictionStore } from '../core/types/calibration.js';
import { predictionFromDecision } from '../core/calibration/tracking.js';
import type {
  AcceptanceResultRecord,
  AttributionRecord,
  CandidateRecord,
  ExecutionAttemptRecord,
  OutcomeRecord,
  RequestRecord,
  RoutingRecord,
  RunAuditStore,
  TelemetryStore,
} from '../core/types/telemetry.js';

import { ASSESSMENT_VERSION } from './schema.js';
import { redactSummary, stableHash } from './redaction.js';

/** Everything needed to record one run. */
export interface RecordRunInput {
  /**
   * Where the run is written.
   *
   * `recordPredictions` is optional because a caller may supply a plain
   * `TelemetryStore`. `openTelemetryStore` returns one that has it, so the
   * production path always scores its predictions; a store without it still
   * records everything else.
   */
  readonly store: TelemetryStore &
    Partial<Pick<PredictionStore, 'recordPredictions'>> &
    Partial<
      Pick<RunAuditStore, 'recordRunAssessment' | 'recordAttribution' | 'recordAcceptanceResults'>
    >;
  readonly requestId: string;
  /** Hashed, never stored. */
  readonly prompt: string;
  /** Hashed, never stored. */
  readonly workspaceRoot: string;
  readonly features: RoutingFeatures;
  /**
   * The run, which carries the decision it actually executed.
   *
   * There is deliberately no separate `decision` input. Until Phase 24 the CLI
   * recorded the decision it had *printed* while the runner routed again on
   * its own, so with learning or exploration in play the record could name a
   * model the run never used. The only decision worth recording is the one on
   * the run.
   */
  readonly run: RunResult;
  /** Injected so a recorded timestamp is testable. */
  readonly now?: number | undefined;
}

/**
 * Record a completed run.
 *
 * Best-effort by design: telemetry must never be able to fail a task that
 * already succeeded. A store that throws is reported through `onProblem` at the
 * call site and the run's own result stands.
 */
export function recordRun(input: RecordRunInput): void {
  const { store, requestId, run } = input;
  const at = input.now ?? Date.now();

  store.recordRequest(requestRecord(input, at));
  store.recordRouting(routingRecord(input, at), candidateRecords(input));

  for (const attempt of run.attempts) store.recordAttempt(attemptRecord(input, attempt, at));

  // Events are deliberately not recorded. The monitor consumes them as they
  // stream past and they are not retained, so recording them would mean keeping
  // a transcript this project has said since Phase 8 it does not keep. Section
  // 75 asks for the execution *path*, which the attempts and escalations carry.

  run.escalations.forEach((escalation, index) => {
    store.recordEscalation({
      requestId,
      sequence: index,
      action: escalation.action,
      fromModelId: escalation.fromModelId,
      toModelId: escalation.toModelId,
      failureType: escalation.failureType,
      reason: redactSummary(escalation.reason) ?? '',
      limitReached: escalation.limitReached,
      at,
    });
  });

  store.recordOutcome(outcomeRecord(input, at));
  recordPrediction(input, at);
  recordAudit(input, at);
}

/**
 * Persist what RoutePilot concluded about the run, and on what comparison.
 *
 * Here rather than at the call site, for the reason `recordPrediction` is: a
 * future caller of `recordRun` cannot forget it. Optional on the store because
 * a caller may hold a plain `TelemetryStore`, and recording an audit it cannot
 * hold should be a no-op rather than a crash.
 *
 * Both comparison scopes are stored. They answer different questions and are
 * allowed to disagree -- an attempt that re-breaks what an earlier one fixed is
 * a regression against its own baseline and unchanged history against the
 * task's -- so keeping one would leave the verdict unexplainable.
 */
function recordAudit(input: RecordRunInput, at: number): void {
  const { store, run, requestId } = input;
  if (store.recordRunAssessment === undefined || store.recordAttribution === undefined) return;

  const rows: AttributionRecord[] = [];
  const acceptance: AcceptanceResultRecord[] = [];

  for (const attempt of run.attempts) {
    for (const [scope, report] of [
      ['task', attempt.taskAttribution],
      ['attempt', attempt.attemptAttribution],
    ] as const) {
      for (const comparison of report.comparisons) {
        rows.push({
          requestId,
          attemptIndex: attempt.index,
          scope,
          check: comparison.check,
          baseline: comparison.baseline,
          after: comparison.after,
          attribution: comparison.attribution,
        });
      }
    }

    // Each configured criterion by position. The comparison above aggregates
    // them -- rightly, since all must pass -- which cannot say *which* one did
    // not, and that is the question an audit of a failed task actually has.
    attempt.acceptanceResults.forEach((passed, ordinal) => {
      acceptance.push({ requestId, attemptIndex: attempt.index, ordinal, passed });
    });
  }

  if (run.learning !== null) {
    // Written before the rows it counts, so a reader that finds fewer than this
    // knows the later write failed rather than that there was nothing to write.
    store.recordRunAssessment({
      attributionRows: rows.length,
      requestId,
      baselineMode: run.baselineMode,
      baselineObserved: run.taskAttribution?.baselineObserved ?? false,
      learningEligibility: run.learning.eligibility,
      learningAttempted: run.learning.attempted,
      learningPersisted: run.learning.persisted,
      assessmentVersion: ASSESSMENT_VERSION,
      recordedAt: at,
    });
  }

  store.recordAttribution(rows);
  store.recordAcceptanceResults?.(acceptance);
}

/**
 * Score the probability the router acted on against what happened.
 *
 * Phase 11 built both halves of this -- `predictionFromDecision` to pair them
 * and `recordPredictions` to store them -- and nothing ever called either. So
 * `loadPredictions` always came back empty, the calibration gate always
 * returned `NOT_ASSESSED`, and the safeguard that exists to withdraw learned
 * probabilities when they are measurably wrong could not reach any other
 * verdict. Six phases of green tests, because the missing piece was a call.
 *
 * It lives here rather than at the CLI call site so that no future caller of
 * `recordRun` can record a run and forget its prediction -- which is the shape
 * of the original defect.
 *
 * `predictionFromDecision` returns `null` whenever the outcome says nothing
 * about prediction quality, so the refusals live there and are shared with
 * learning.
 */
function recordPrediction(input: RecordRunInput, at: number): void {
  const { store, run } = input;
  if (store.recordPredictions === undefined) return;
  if (run.outcome === 'unverified') return;
  if (run.attributable === null) return;

  // The narrowed view, the same one learning was given. `run.score` is what
  // validation observed, which includes failures that pre-date the attempt --
  // grading a prediction about *this model* against those would score it for
  // the state of someone's repository.
  const record = predictionFromDecision(
    run.decision,
    run.attributable.outcome,
    run.attributable.score,
    {
      requestId: input.requestId,
      scope: input.features.task.scope,
      at,
    },
  );
  if (record === null) return;

  store.recordPredictions([record]);
}

function requestRecord(input: RecordRunInput, at: number): RequestRecord {
  const { task, repository, context } = input.features;

  return {
    requestId: input.requestId,
    createdAt: at,
    taskType: task.taskType,
    scope: input.features.task.scope,
    // Length and hash, never the text.
    promptLength: input.prompt.length,
    promptHash: stableHash(input.prompt),
    ambiguity: task.ambiguity,
    risk: task.risk,
    reasoningRequirement: task.reasoningRequirement,
    novelty: task.novelty,
    repositoryHash: stableHash(input.workspaceRoot),
    primaryLanguage: repository.primaryLanguage,
    fileCount: repository.fileCount,
    isMonorepo: repository.isMonorepo,
    analysisLevel: input.features.analysisLevel,
    contextRequirement: context.contextRequirement,
    estimatedInputTokens: context.estimatedInputTokens,
    estimatedOutputTokens: context.estimatedOutputTokens,
  };
}

function routingRecord(input: RecordRunInput, at: number): RoutingRecord {
  const { decision } = input.run;
  const { policy } = decision;

  return {
    requestId: input.requestId,
    selectedModelId: decision.selectedModelId,
    outcome: decision.outcome,
    staticTierPrior: decision.staticTierPrior,
    minimumSuccessProbability: policy.minimumSuccessProbability,
    maxRisk: policy.maxRisk,
    requestBudget: policy.requestBudget ?? null,
    currency: policy.currency,
    // The decision's own flag, not a guess reconstructed from the text of its
    // exclusion reasons. Those describe candidates that were *hard-excluded*,
    // so a selection that knowingly went over budget under `allow-fallback`
    // recorded `false` -- the audit disagreeing with the run it audits, on the
    // one field a reader would consult to find overspending.
    budgetExceeded: decision.budgetExceeded,
    candidateCount: decision.evaluations.length,
    excludedCount: decision.excluded.length,
    decidedAt: at,
  };
}

function candidateRecords(input: RecordRunInput): readonly CandidateRecord[] {
  return input.run.decision.evaluations.map((evaluation) => ({
    requestId: input.requestId,
    modelId: evaluation.modelId,
    tier: evaluation.tier,
    successProbability: evaluation.successProbability,
    expectedTotalCost: evaluation.cost.expectedTotalToSuccess,
    initialCost: evaluation.cost.initial,
    risk: evaluation.risk,
    estimatedLatencySeconds: evaluation.estimatedLatencySeconds,
    viable: evaluation.viable,
    selected: evaluation.modelId === input.run.decision.selectedModelId,
    usedTierDefault: evaluation.usedTierDefault,
  }));
}

function attemptRecord(
  input: RecordRunInput,
  attempt: RunResult['attempts'][number],
  at: number,
): ExecutionAttemptRecord {
  return {
    requestId: input.requestId,
    attemptIndex: attempt.index,
    modelId: attempt.modelId,
    // Resolved from the model id's provider prefix, which the config schema
    // guarantees is present.
    providerId: attempt.modelId.split('/')[0] ?? 'unknown',
    adapterId: attempt.adapterId ?? 'unknown',
    startedAt: at,
    durationMs: attempt.durationMs,
    // Execution completion is separate from verification.
    status: attempt.failureType === null ? 'completed' : 'failed',
    failureType: attempt.failureType,
    errorSummary: redactSummary(attempt.failureReason),
    estimatedCost: attempt.estimatedCost,
    cost: attempt.cost,
    costSource:
      attempt.usage === null
        ? 'estimate'
        : attempt.usageComplete === false
          ? 'partial-usage'
          : 'reported-usage',
    // Null means the adapter did not report usage. It is never converted to a
    // zero, which would fabricate a free call and corrupt reconciliation.
    inputTokens: attempt.usage?.inputTokens ?? null,
    outputTokens: attempt.usage?.outputTokens ?? null,
    cacheReadTokens: attempt.usage?.cacheReadTokens ?? null,
    cacheWriteTokens: attempt.usage?.cacheWriteTokens ?? null,
    reportedCost: attempt.usage?.reportedCost ?? null,
    toolCalls: attempt.toolCalls,
    toolFailures: attempt.toolFailures,
    filesChanged: attempt.changedFiles.length,
    struggleScore: attempt.struggleScore,
    modelAttributableStruggle: attempt.modelAttributableStruggle,
  };
}

function outcomeRecord(input: RecordRunInput, at: number): OutcomeRecord {
  const { run } = input;
  const score = run.score;
  const signals = run.signals;

  return {
    requestId: input.requestId,
    // Straight from the signals the score was computed from. Null means the
    // check did not run, which is not the same as failing it.
    syntaxValid: signals?.syntaxValid ?? null,
    lintPassed: signals?.lintPassed ?? null,
    buildPassed: signals?.buildPassed ?? null,
    testsPassed: signals?.testsPassed ?? null,
    taskCriteriaMet: signals?.taskCriteriaMet ?? null,
    // Nothing has asked the user, so nothing is claimed. `userAccepted` is a
    // signal a later `routepilot feedback` would supply; inferring it from a
    // green build would be inventing consent.
    userAccepted: signals?.userAccepted ?? null,
    userCancelled: run.outcome === 'cancelled',
    userRePrompted: signals?.userRePrompted ?? false,
    userReverted: signals?.userReverted ?? false,
    manualEditRequired: signals?.manualEditRequired ?? false,
    // The escalations the runner *counted*, not the decisions it recorded.
    // `run.escalations` holds every decision including `retry`, `stop` and
    // `ask-user`, so a retried single-model run was stored as an escalated one
    // and disagreed with the `TaskOutcome` the admission gates actually read.
    escalationCount: run.attempts.filter((attempt) => attempt.viaEscalation).length,
    // Distinct, matching `TaskOutcome.modelsUsed`. Undeduped, two attempts on
    // one model read as two models and looked like an escalation chain.
    modelsUsed: [...new Set(run.attempts.map((attempt) => attempt.modelId))],
    totalCost: run.totalCost,
    currency: input.run.decision.policy.currency,
    totalLatencyMs: run.attempts.reduce((total, attempt) => total + attempt.durationMs, 0),
    failureType: run.attempts.at(-1)?.failureType ?? null,
    successScore: score?.score ?? null,
    evidence: score?.evidence ?? 0,
    // The scorer's own verdict, not a second opinion derived from the attempts.
    // Recomputing it here meant an ENVIRONMENT_FAILURE -- which is explicitly
    // not model-attributable -- was stored as attributable, in the very column
    // migration 2 indexes "for learning queries".
    //
    // Boolean on purpose, and conservative: it answers "may this outcome inform
    // beliefs about the model", so a run that produced no score at all answers
    // no. It is never evidence that a failure was *unrelated* to the model.
    modelAttributable: run.score?.modelAttributable ?? false,
    recordedAt: at,
  };
}
