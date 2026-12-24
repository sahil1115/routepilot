/**
 * The task runner (spec sections 17, 22, 27 and 31).
 *
 * Joins the pipeline:
 *
 * ```
 * route -> execute -> monitor -> validate -> classify -> escalate -> score
 *                        ^                                   |
 *                        +-------------- retry / handoff -----+
 * ```
 *
 * Every stage is a component tested in isolation; this is what connects them.
 *
 * The loop guarantees four things. A failure is classified before anything is
 * decided about it, so a provider outage does not buy a more expensive model to
 * solve a problem it does not have (section 22). Only a model-attributable
 * failure updates beliefs -- an outage, a cancellation or an ambiguous request
 * says nothing about the model, and recording it would corrupt learning
 * (principle 10). Escalation is bounded, and a run that exhausts its limits
 * stops with a reason. And the next model is briefed with a compact summary,
 * not handed a transcript (section 28).
 *
 * The clock is injected and durations come from it alone, so a replay with a
 * scripted clock produces identical results.
 */

import type { AgentEvent, AgentExecutionRequest } from '../types/agent.js';
import type { BaselineMode, ExecutionSignals, ValidationReport } from '../types/execution.js';
import type { FailureType } from '../types/failure.js';
import type { ModelSpec } from '../types/model.js';
import type { ContextHandoff, ExecutionAttempt } from '../types/escalation.js';
import type { AttributableEvidence, TaskOutcome } from '../types/outcome.js';
import type { RoutingDecision } from '../types/routing.js';
import type {
  ExecutorPort,
  RunAttempt,
  RunEscalation,
  RunOutcome,
  RunRequest,
  RunResult,
} from '../types/run.js';
import type { Clock, WorkspaceObserverPort } from '../ports.js';
import { isAborted, systemClock } from '../ports.js';
import type { ModelRegistry } from '../registry/model-registry.js';
import type { RoutingEngine } from '../routing/routing-engine.js';
import type { ValidationEngine } from '../execution/validation.js';
import type { LearnedSuccessModel } from '../learning/success-model.js';
import type { AdmissionReason, LearningRecord } from '../types/learning.js';
import { ExecutionMonitor } from '../execution/monitor.js';
import { FailureClassifier } from '../execution/failure-classifier.js';
import { StruggleMonitor } from '../execution/struggle.js';
import { EscalationEngine, DEFAULT_ESCALATION_LIMITS } from '../escalation/escalation-engine.js';
import { reportFailures } from '../escalation/failure-report.js';
import type { EscalationLimits } from '../types/escalation.js';
import { OutcomeRecorder, emptyOutcome } from '../outcome/outcome-recorder.js';
import { attributableEvidence } from '../outcome/attributable-evidence.js';
import { admissionReason, observationFromOutcome } from '../learning/success-model.js';
import { priceModelTokens } from '../pricing.js';
import { checkVerdict, verificationVerdict } from '../execution/validation.js';
import type { AggregatedUsage } from '../types/run.js';
import { usageIsComplete } from '../types/run.js';
import { compareValidation, statedBaseline } from '../execution/attribution.js';

/**
 * Changed files assumed when planning the baseline.
 *
 * The real count is only known after the agent has run, and the baseline must
 * be observed before that. One is the conservative assumption: it plans as if
 * the agent will touch something, which is what every plan except the
 * changed-nothing case does anyway. Planning for zero would skip the baseline
 * for the non-code task types and leave exactly the runs that later turn out to
 * have edited files with nothing to compare against.
 */
const BASELINE_ASSUMED_CHANGES = 1;

/** Everything the runner needs wired in. */
export interface TaskRunnerOptions {
  readonly models: ModelRegistry;
  /**
   * Routes a request that arrives without a decision.
   *
   * Optional, because a caller that has already routed passes its decision on
   * the request and the runner must execute exactly that. A runner with no
   * router and no decision has nothing to run and says so.
   */
  readonly router?: RoutingEngine | undefined;
  readonly executor: ExecutorPort;
  /** Post-execution validation. Absent means nothing is checked. */
  readonly validation?: ValidationEngine | undefined;
  /** Where observations are recorded, when learning is on. */
  readonly learned?: LearnedSuccessModel | undefined;
  readonly limits?: EscalationLimits | undefined;
  readonly clock?: Clock | undefined;
  /**
   * Whether to observe the workspace's state before the agent runs.
   *
   * Defaults to `observe`. A runner that validates after a run but never
   * before it cannot tell a failure the model caused from one that was already
   * there — and defaulting to `skip` would mean the only callers protected from
   * that are the ones who thought to ask, which is how this went unnoticed for
   * seven phases.
   */
  readonly baseline?: BaselineMode | undefined;
  /**
   * Whether the repository already failed validation before the run, stated by
   * the caller rather than observed.
   *
   * An override for a caller that already knows — it wins over the observed
   * baseline. Absent means "not stated", which is **not** the same as `false`:
   * with no observation and no override the baseline stays unknown, and an
   * unknown baseline must never read as a healthy one.
   */
  readonly repositoryBrokenBeforeRun?: boolean | undefined;
  /**
   * Observes what actually changed in the workspace.
   *
   * Absent means the runner believes the agent's own account, which is a lower
   * bound: an edit made through a shell command appears in no tool event, so a
   * run that changed files could be recorded as having changed none -- and the
   * count decides whether anything is validated.
   */
  readonly workspace?: WorkspaceObserverPort | undefined;
}

/** Runs one task to a conclusion. */
export class TaskRunner {
  readonly #models: ModelRegistry;
  readonly #router: RoutingEngine | undefined;
  readonly #executor: ExecutorPort;
  readonly #validation: ValidationEngine | undefined;
  readonly #learned: LearnedSuccessModel | undefined;
  readonly #limits: EscalationLimits;
  readonly #clock: Clock;
  readonly #baselineMode: BaselineMode;
  /** Stated by the caller. `undefined` means "not stated", never "healthy". */
  readonly #repositoryBrokenOverride: boolean | undefined;
  readonly #workspace: WorkspaceObserverPort | undefined;

  readonly #classifier = new FailureClassifier();
  readonly #struggle = new StruggleMonitor();
  readonly #escalation = new EscalationEngine();
  readonly #outcomes = new OutcomeRecorder();

  constructor(options: TaskRunnerOptions) {
    this.#models = options.models;
    this.#router = options.router;
    this.#executor = options.executor;
    this.#validation = options.validation;
    this.#learned = options.learned;
    this.#limits = options.limits ?? DEFAULT_ESCALATION_LIMITS;
    this.#clock = options.clock ?? systemClock;
    this.#baselineMode = options.baseline ?? 'observe';
    // Deliberately not `?? false`. That literal was the whole defect: it made
    // "nobody looked" indistinguishable from "it was proven healthy", and every
    // production run took the second reading.
    this.#repositoryBrokenOverride = options.repositoryBrokenBeforeRun;
    this.#workspace = options.workspace;
  }

  /** Run one task. Never throws for a routine outcome. */
  async run(request: RunRequest): Promise<RunResult> {
    // A supplied decision is executed as-is. Routing again here would let the
    // run diverge from the plan the caller printed, and every record of the
    // run would then be attributed to a decision that never executed.
    const decision = request.decision ?? this.#route(request);

    // The router declined. It has already decided what to say, and second
    // guessing it here would mean two places choosing whether to spend money.
    if (decision.selectedModelId === null) {
      return this.#finishWithoutRunning(request, decision);
    }

    // A decision can knowingly exceed the request budget -- only ever an
    // explicitly requested model, and only when the configured behaviour
    // permits it. The CLI decides that before calling; the runner refuses
    // otherwise, so no future caller can execute an over-budget decision by
    // omitting a check it did not know about.
    if (decision.budgetExceeded && request.allowOverBudget !== true) {
      return this.#finishWithoutRunning(request, decision, {
        outcome: 'stopped',
        reason:
          `"${decision.selectedModelId}" exceeds the request budget and no budget override ` +
          `was given, so nothing was run.`,
      });
    }

    return this.#loop(request, decision, decision.selectedModelId);
  }

  #route(request: RunRequest): RoutingDecision {
    if (this.#router === undefined) {
      throw new Error(
        'TaskRunner was given neither a routing decision nor a router; there is nothing to run.',
      );
    }
    return this.#router.route({
      features: request.features,
      policy: request.policy,
      ...(request.requestedModelId === undefined
        ? {}
        : { requestedModelId: request.requestedModelId }),
      ...(request.requiredCapabilities === undefined
        ? {}
        : { requiredCapabilities: request.requiredCapabilities }),
    });
  }

  /** Attempt, classify, escalate, repeat. */
  async #loop(
    request: RunRequest,
    decision: RoutingDecision,
    firstModelId: string,
  ): Promise<RunResult> {
    const attempts: RunAttempt[] = [];
    const escalations: RunEscalation[] = [];
    const startedAt = this.#clock.now();

    // Before anything executes, and once for the whole task. A baseline cannot
    // be recovered after the agent has edited the workspace, and re-observing it
    // between attempts would measure the previous attempt's damage rather than
    // the state the task started from.
    const baseline = await this.#observeBaseline(request);

    let modelId: string | null = firstModelId;
    let handoff: ContextHandoff | null = null;
    let viaEscalation = false;
    let totalCost = 0;
    // Carried out of the loop so a *failed* run still records what was checked.
    // Reporting a run whose tests demonstrably failed as "not evaluated" would
    // be the same absent-is-not-zero mistake in reverse: the evidence exists.
    let lastValidation: ValidationReport | undefined;
    // The state the *next* attempt begins in, which is not the same thing.
    //
    // `lastValidation` deliberately keeps an older report when an attempt
    // produces none, so a failed run still reports what was checked. Reusing it
    // as a baseline would silently compare an attempt against a state two
    // attempts old, which is exactly the false attribution this all exists to
    // stop. Tracked separately, and allowed to become unknown.
    let priorObservation: ValidationReport | undefined = baseline;
    // The state the *current model* began in. A model retried over its own
    // damage did not inherit it: compared with what its first try left behind,
    // a suite it broke and then failed to repair would read as one that was
    // already broken when it arrived.
    let modelStart: ValidationReport | undefined = baseline;
    let isFirstModel = true;
    // What the checks said about the workspace as it now is, for the next
    // attempt to read.
    let failures: string | null = null;

    while (modelId !== null) {
      // Before every attempt, including the first: the baseline above runs the
      // repository's own checks, which is long enough to change one's mind in.
      if (isAborted(request.signal)) {
        return this.#finish(request, decision, attempts, escalations, totalCost, {
          outcome: 'cancelled',
          reason:
            attempts.length === 0
              ? 'The user cancelled the run before the agent was started.'
              : 'The user cancelled the run.',
          validation: lastValidation,
        });
      }

      const model = this.#models.get(modelId);
      if (model === undefined) {
        return this.#finish(request, decision, attempts, escalations, totalCost, {
          outcome: 'failed',
          reason: `Model "${modelId}" is no longer configured.`,
        });
      }

      const attempt = await this.#attempt(
        request,
        decision,
        model,
        handoff,
        viaEscalation,
        attempts.length,
        baseline,
        modelStart,
        isFirstModel,
        failures,
      );
      attempts.push(attempt.record);
      totalCost += attempt.record.cost;
      lastValidation = attempt.validation ?? lastValidation;

      if (attempt.validation !== undefined) {
        priorObservation = attempt.validation;
        failures = reportFailures(attempt.validation, attempt.record.taskAttribution);
      } else if (attempt.record.changedFiles.length > 0) {
        // It touched files and nothing checked them. The workspace has moved
        // and nobody knows where, so the next attempt has no baseline rather
        // than a stale one.
        priorObservation = undefined;
        failures = null;
      }
      // Otherwise nothing was changed and nothing was run -- a provider outage
      // before execution, say -- so the last real observation still stands.
      // Dropping it there would blind every later attempt to its own damage
      // because an earlier one never reached the workspace.

      // Ahead of the verdict below. An agent interrupted after it finished but
      // before it was checked reports no failure, and calling that `unverified`
      // would say the checks could not run rather than that they were stopped.
      const interrupted = isAborted(request.signal) && !attempt.record.succeeded;

      if (attempt.record.failureType === null && !interrupted) {
        // "Nothing failed" and "something passed" are different claims, and
        // only the second is a success. A run nobody could check reports
        // `unverified` and says why.
        const verified = attempt.record.succeeded;
        return this.#finish(request, decision, attempts, escalations, totalCost, {
          outcome: verified ? 'succeeded' : 'unverified',
          reason: verified
            ? `"${model.id}" completed the task and validation passed.`
            : `"${model.id}" reported completing the task, but nothing verified it: ` +
              `${describeUnverified(attempt.validation)}.`,
          validation: attempt.validation,
        });
      }

      // A cancelled run is a decision by the user, not a failure of anything.
      // It ends the run immediately and teaches nothing (spec section 32).
      if (interrupted || attempt.record.failureType === 'USER_CANCELLED') {
        return this.#finish(request, decision, attempts, escalations, totalCost, {
          outcome: 'cancelled',
          reason: 'The user cancelled the run.',
          validation: lastValidation,
        });
      }

      const next = this.#escalation.decide({
        originalTask: request.task,
        repositoryRoot: request.workspaceRoot,
        branch: request.branch ?? null,
        features: request.features,
        currentModel: model,
        attempts: attempts.map(toExecutionAttempt),
        classification: attempt.classification,
        struggle: attempt.struggle,
        limits: this.#limits,
        totalCost,
        elapsedMs: this.#clock.now() - startedAt,
        eligibleModels: this.#eligible(decision),
        // What the router projected, so the escalation the runner takes is the
        // one the router priced.
        projections: projectionsOf(decision),
      });

      // The budget is applied *before* the next attempt, not after. The engine
      // stops once spend has reached the cap; on its own that permits one more
      // attempt that lands over it, and across retries and escalations a request
      // budget would then bound nothing. Projecting the next attempt closes
      // that gap without touching the engine's own rules.
      const unaffordable = this.#unaffordable(next.targetModelId, totalCost, request, decision);
      if (unaffordable !== null) {
        escalations.push({
          action: 'stop',
          fromModelId: model.id,
          toModelId: next.targetModelId,
          failureType: attempt.classification.failureType,
          reason: unaffordable,
          modelAttributable: next.modelAttributable,
          limitReached: 'cost',
        });
        return this.#finish(request, decision, attempts, escalations, totalCost, {
          outcome: 'stopped',
          reason: unaffordable,
          validation: lastValidation,
        });
      }

      escalations.push({
        action: next.action,
        fromModelId: model.id,
        toModelId: next.targetModelId,
        failureType: attempt.classification.failureType,
        reason: next.reason,
        modelAttributable: next.modelAttributable,
        limitReached: next.limitReached,
      });

      switch (next.action) {
        case 'retry':
          modelId = model.id;
          handoff = next.handoff;
          viaEscalation = false;
          break;

        case 'escalate-vertical':
        case 'escalate-horizontal':
        case 'provider-fallback':
          modelId = next.targetModelId;
          handoff = next.handoff;
          viaEscalation = true;
          modelStart = priorObservation;
          isFirstModel = false;
          break;

        case 'ask-user':
          return this.#finish(request, decision, attempts, escalations, totalCost, {
            outcome: 'needs-clarification',
            reason: next.reason,
            question: next.question ?? null,
            validation: lastValidation,
          });

        case 'stop':
        default:
          return this.#finish(request, decision, attempts, escalations, totalCost, {
            outcome: 'stopped',
            reason: next.reason,
            validation: lastValidation,
          });
      }
    }

    return this.#finish(request, decision, attempts, escalations, totalCost, {
      outcome: 'stopped',
      reason: 'No further model was available.',
      validation: lastValidation,
    });
  }

  /** One execution, monitored, validated and classified. */
  async #attempt(
    request: RunRequest,
    decision: RoutingDecision,
    model: ModelSpec,
    handoff: ContextHandoff | null,
    viaEscalation: boolean,
    index: number,
    taskBaseline: ValidationReport | undefined,
    modelStart: ValidationReport | undefined,
    isFirstModel: boolean,
    failures: string | null,
  ): Promise<{
    record: RunAttempt;
    classification: ReturnType<FailureClassifier['classify']>;
    struggle: ReturnType<StruggleMonitor['assess']>;
    validation: ValidationReport | undefined;
  }> {
    const startedAt = this.#clock.now();

    const executionRequest: AgentExecutionRequest = {
      requestId: request.requestId,
      prompt: request.task,
      workspaceRoot: request.workspaceRoot,
      taskType: request.features.task.taskType,
      requiredCapabilities: request.requiredCapabilities ?? {},
      estimatedContextTokens: request.features.context.contextRequirement,
      // A briefing, never a transcript (spec section 28).
      ...(handoff === null ? {} : { priorAttemptSummary: summarise(handoff, failures) }),
    };

    // Observed before the agent runs, so what it did can be compared with what
    // it said it did. Null means the workspace cannot be observed this way --
    // unknown, and treated below as "assume it was touched".
    const before = await this.#workspace?.snapshot(request.workspaceRoot);

    const outcome = await this.#execute(executionRequest, model, request.signal);
    const signals = observeAll(outcome.events, this.#clock);

    const observed =
      before === undefined || before === null
        ? null
        : await this.#workspace?.changedSince(request.workspaceRoot, before);

    // A finished run is validated against its full plan. A *failed* one that
    // nonetheless edited files gets a lightweight plan instead — syntax only,
    // never the test suite — because "the model left the workspace broken" and
    // "the provider returned 503" are different failures with different
    // remedies, and until Phase 25 nothing could tell them apart: validation
    // ran only on success, so the classifier's `weakness.broke-validation`
    // rule was unreachable on the one path it was written for.
    //
    // An agent that changed nothing cannot have broken anything, so that case
    // is skipped rather than paid for.
    //
    // "Changed nothing" is now an *observation* where one can be made. An
    // agent's own account of which files it touched comes from its tool events,
    // and an edit made through a shell command appears in none of them -- so a
    // task that rewrote a file with `sed` could be recorded as changing nothing
    // and skip the checks that would have caught it. Where the workspace cannot
    // be observed at all, the reported count is used and the unknown is
    // resolved towards validating rather than away from it.
    // Any execution's edits count, not only the final one's.
    const reportedTouch =
      outcome.touchedWorkspace === true || outcome.result.changedFiles.length > 0;
    const touched =
      observed === null || observed === undefined ? reportedTouch : observed.length > 0;

    // Named files from both sources. The agent knows what it meant to edit; git
    // knows what actually changed. Neither is a superset of the other.
    const changedFiles = [...new Set([...outcome.result.changedFiles, ...(observed ?? [])])].sort();

    const validation =
      outcome.result.status === 'completed'
        ? await this.#validate(request, outcome, touched)
        : touched
          ? await this.#validateAfterFailure(request)
          : undefined;

    // Completion without evidence stops as unverified, never as a failure
    // that would spend money on another attempt.
    const completed = outcome.result.status === 'completed' && (validation?.passed ?? true);
    const succeeded = completed && verificationVerdict(validation) === 'verified';

    // Two comparisons, because they answer two questions and can disagree.
    // Against the state the task began in: the net effect a user asks about.
    // Against the state *this model* began in: what this attempt is
    // answerable for. In an escalation chain where one attempt repairs a check
    // and the next re-breaks it, only the second sees the regression.
    //
    // A caller that states the prior state outright replaces the observation --
    // resolved once, here, so the classifier and the learning filter cannot
    // reach different conclusions about the same run.
    const stated = this.#repositoryBrokenOverride;
    const statedStart = stated === undefined ? undefined : statedBaseline(stated, validation);

    // The task began in the state the caller stated, and that stays true for
    // every attempt -- it is what the *task* started from.
    const taskAttribution = compareValidation(statedStart ?? taskBaseline, validation);

    // The model began there only if it is the first one. Letting the stated
    // baseline stand in for every attempt made an escalation chain unattributable:
    // one attempt repairs a check, the next re-breaks it, and comparing the
    // second against the task's starting state reads that as inherited.
    const attemptAttribution = compareValidation(
      isFirstModel ? (statedStart ?? modelStart) : modelStart,
      validation,
    );

    const classification = this.#classifier.classify({
      signals,
      ...(outcome.result.failureType === undefined
        ? {}
        : { adapterFailureType: outcome.result.failureType }),
      ...(outcome.result.errorSummary === undefined
        ? {}
        : { adapterErrorSummary: outcome.result.errorSummary }),
      ...(validation === undefined ? {} : { validation }),
      changedFiles,
      taskAmbiguity: request.features.task.ambiguity,
      // The structured comparison, per check. Blame is about what *this*
      // attempt did, so it is the attempt-level one -- against the state this
      // attempt began in, not the state the task began in.
      attribution: attemptAttribution,
      brokenDuringTask: taskAttribution.newRegression,
      // Passed only when a caller actually stated it, and it outranks the
      // comparison there. Omitted otherwise, so the classifier is never handed
      // a value it would read as "proven healthy" when nobody looked.
      ...(this.#repositoryBrokenOverride === undefined
        ? {}
        : { repositoryBrokenBeforeRun: this.#repositoryBrokenOverride }),
    });

    const durationMs = this.#clock.now() - startedAt;
    const struggle = this.#struggle.assess(signals);

    const estimatedCost = this.#estimate(model, request, decision);
    // Across every execution the adapter made, not just the last. A retried
    // attempt spends tokens on each run, and pricing only the final result
    // billed a retry as though it had been a first-time success.
    const aggregate =
      outcome.usage ??
      // An executor that does not track executions still reports a result, and
      // that result's usage is one execution's worth.
      (outcome.result.usage === undefined
        ? undefined
        : { totals: outcome.result.usage, executions: 1, reported: 1 });
    const usage = aggregate?.totals ?? null;
    const usageComplete =
      usage === null ? null : aggregate === undefined ? true : usageIsComplete(aggregate);

    return {
      record: {
        index,
        modelId: model.id,
        tier: model.tier,
        succeeded,
        failureType: completed ? null : classification.failureType,
        failureReason: completed ? null : classification.reason,
        adapterErrorSummary: outcome.result.errorSummary ?? null,
        estimatedCost,
        // Cancelled while an adapter was still being chosen: nothing was sent, so
        // nothing was spent, and the estimate would be a charge for no work.
        cost:
          outcome.result.status === 'cancelled' && outcome.adapterAttempts === 0
            ? 0
            : this.#cost(model, aggregate, estimatedCost),
        attemptAttribution,
        taskAttribution,
        acceptanceResults: (validation?.results ?? [])
          .filter((result) => result.check === 'acceptance')
          .map((result) => result.passed),
        usage,
        usageComplete,
        durationMs,
        changedFiles,
        failedChecks: failedChecks(validation),
        viaEscalation,
        handoff,
        adapterId: outcome.adapterId,
        toolCalls: signals.toolCalls,
        toolFailures: signals.toolFailures,
        struggleScore: struggle.score,
        modelAttributableStruggle: struggle.modelAttributableScore,
      },
      classification,
      struggle,
      validation,
    };
  }

  /**
   * What the workspace looked like before the agent touched it.
   *
   * Reuses the same {@link ValidationEngine} the run is judged by, so the
   * before and after verdicts come from the identical commands — a baseline
   * produced by a second, parallel mechanism would not be comparable, which is
   * the only thing it exists to be.
   *
   * **Acceptance criteria are deliberately excluded.** A criterion describes
   * the task being asked for, so it is *expected* to fail beforehand: "fix the
   * login bug" ships a check that proves the bug. Comparing it against a
   * baseline would turn the very evidence of success into a regression.
   *
   * Returns `undefined` when nothing was established, and the caller must read
   * that as unknown rather than healthy.
   */
  async #observeBaseline(request: RunRequest): Promise<ValidationReport | undefined> {
    if (this.#baselineMode === 'skip' || this.#validation === undefined) return undefined;
    // A caller that already knows is not made to pay for measuring it again.
    // The override wins either way, so observing here would spend a full pass
    // of the repository's checks on an answer that would then be discarded.
    if (this.#repositoryBrokenOverride !== undefined) return undefined;

    const planned = this.#validation.planFor(
      request.features.task.taskType,
      request.features.task.scope,
      BASELINE_ASSUMED_CHANGES,
    );
    const checks = planned.checks.filter((check) => check !== 'acceptance');
    if (checks.length === 0) return undefined;

    return this.#validation.run(
      {
        checks,
        rationale:
          'observed before execution, so a check that was already failing is not ' +
          'blamed on the model',
      },
      request.workspaceRoot,
      request.signal,
    );
  }

  /**
   * Run the agent, and say so when it was the user who ended it.
   *
   * Ctrl-C in a terminal reaches the agent directly as well as RoutePilot, so
   * an agent may exit by itself, with an error of its own, before it is told to
   * stop. That is still a cancellation: reported as the failure it looks like,
   * it would be escalated to a dearer model and held against this one.
   */
  async #execute(
    executionRequest: AgentExecutionRequest,
    model: ModelSpec,
    signal: AbortSignal | undefined,
  ): Promise<Awaited<ReturnType<ExecutorPort['execute']>>> {
    const outcome = await this.#executor.execute(executionRequest, model, signal);
    if (!isAborted(signal) || outcome.result.status !== 'failed') return outcome;
    return {
      ...outcome,
      result: {
        ...outcome.result,
        status: 'cancelled',
        failureType: 'USER_CANCELLED',
        errorSummary: 'the run was cancelled',
      },
    };
  }

  /** Run post-execution validation, when an engine is configured. */
  async #validate(
    request: RunRequest,
    outcome: Awaited<ReturnType<ExecutorPort['execute']>>,
    touched: boolean,
  ): Promise<ValidationReport | undefined> {
    if (this.#validation === undefined) return undefined;

    const plan = this.#validation.planFor(
      request.features.task.taskType,
      request.features.task.scope,
      // The planner only distinguishes zero from nonzero, and "nonzero" has to
      // mean any execution -- a workspace edited by an abandoned execution is
      // edited whatever the final result says.
      touched ? Math.max(outcome.result.changedFiles.length, 1) : 0,
    );
    if (plan.checks.length === 0) return undefined;

    return this.#validation.run(plan, request.workspaceRoot, request.signal);
  }

  /**
   * Cheap damage check after a failed attempt.
   *
   * Deliberately syntax-only. The question here is narrow — did the model leave
   * the workspace broken, or did something outside it fail — and running a test
   * suite to answer it would spend minutes and money on a run that has already
   * failed. Syntax is the check that most cheaply separates the two.
   */
  async #validateAfterFailure(request: RunRequest): Promise<ValidationReport | undefined> {
    if (this.#validation === undefined) return undefined;

    return this.#validation.run(
      {
        checks: ['syntax'],
        rationale:
          'the attempt failed after changing files, so syntax is checked to tell ' +
          'model damage from an environment or provider failure',
      },
      request.workspaceRoot,
      request.signal,
    );
  }

  /**
   * What the attempt cost.
   *
   * Reported usage is preferred over the estimate: an estimate is what the
   * router expected to spend and an actual is what was spent, and only the
   * second belongs in a total shown to a user.
   */
  #cost(model: ModelSpec, usage: AggregatedUsage | undefined, estimate: number): number {
    const totals = usage?.totals ?? null;
    const measured =
      totals === null
        ? 0
        : priceModelTokens(model, {
            inputTokens: totals.inputTokens,
            outputTokens: totals.outputTokens,
            ...(totals.cacheReadTokens === undefined
              ? {}
              : { cacheReadTokens: totals.cacheReadTokens }),
            ...(totals.cacheWriteTokens === undefined
              ? {}
              : { cacheWriteTokens: totals.cacheWriteTokens }),
          }).totalCost;

    // Executions that reported nothing still spent something. Pricing only what
    // was reported left the request budget enforced against an undercount: a
    // retried attempt whose first execution said nothing was billed as though
    // it had never happened. Their tokens are unknown, so they are *estimated* —
    // which is why such a total is recorded as `partial-usage` and kept out of
    // cost calibration rather than reconciled as a measurement.
    const unreported = Math.max((usage?.executions ?? 0) - (usage?.reported ?? 0), 0);
    // An attempt costs at least one execution's worth even when the adapter
    // never got far enough to say so, or reported no executions at all.
    const assumed = unreported === 0 && totals === null ? 1 : unreported;

    return measured + assumed * estimate;
  }

  /**
   * What one attempt on this model is expected to cost, before it runs.
   *
   * The router's own projection is preferred, because it is the *corrected*
   * one: where measured spend has repriced a model, `cost.initial` carries that
   * correction and raw token pricing does not. Pricing the tokens again here
   * meant the budget check that decides whether to start another attempt used a
   * figure the router had already established was too low -- by 4x on real
   * traffic -- while the same run's routing used the corrected one.
   *
   * Falling back to raw pricing covers a model the router never evaluated,
   * which is the only case where there is nothing better to use.
   */
  #estimate(model: ModelSpec, request: RunRequest, decision?: RoutingDecision): number {
    const projected = decision?.evaluations.find((candidate) => candidate.modelId === model.id)
      ?.cost.initial;
    if (projected !== undefined) return projected;

    return priceModelTokens(model, {
      inputTokens: request.features.context.estimatedInputTokens,
      outputTokens: request.features.context.estimatedOutputTokens,
    }).totalCost;
  }

  /**
   * Why the next attempt cannot be afforded, or null when it can.
   *
   * Only a total-cost limit is projected. Time cannot be estimated for an
   * attempt that has not started, and the engine already counts escalations
   * and retries exactly.
   */
  #unaffordable(
    targetModelId: string | null,
    totalCost: number,
    request: RunRequest,
    decision: RoutingDecision,
  ): string | null {
    const cap = this.#limits.maxTotalCost;
    if (cap === undefined || targetModelId === null) return null;

    const target = this.#models.get(targetModelId);
    if (target === undefined) return null;

    const next = this.#estimate(target, request, decision);
    const projected = totalCost + next;
    if (projected <= cap) return null;

    return (
      `Stopping rather than running "${target.id}": it is expected to cost ${next.toFixed(4)}, ` +
      `which would bring the total to ${projected.toFixed(4)} against a limit of ${cap.toFixed(4)}.`
    );
  }

  /**
   * Models escalation may move to, in the order the router ranked them.
   *
   * Only candidates the router marked viable. Escalation widens which
   * *acceptable* model runs next; it never lowers the bar, which is the same
   * rule exploration was held to in Phase 13. Without this filter a vertical
   * move could land on a model the router had marked over budget, below the
   * confidence threshold or too slow, simply because it was evaluated.
   */
  #eligible(decision: RoutingDecision): ModelSpec[] {
    return decision.evaluations
      .filter((candidate) => candidate.viable)
      .map((candidate) => this.#models.get(candidate.modelId))
      .filter((model): model is ModelSpec => model !== undefined);
  }

  /** The router selected nothing. */
  #finishWithoutRunning(
    request: RunRequest,
    decision: RoutingDecision,
    override?: { outcome: RunOutcome; reason: string },
  ): RunResult {
    const outcome: RunOutcome =
      override?.outcome ?? (decision.outcome === 'ask-user' ? 'needs-clarification' : 'no-model');
    const reason = override?.reason ?? decision.reason;

    return {
      requestId: request.requestId,
      outcome,
      decision,
      signals: null,
      attempts: [],
      escalations: [],
      finalModelId: null,
      totalCost: 0,
      overspend: null,
      // Nothing ran, so nothing was evaluated. `null`, not a zero score.
      score: null,
      attributable: null,
      // No outcome was ever offered, so there is no refusal to report either.
      learning: null,
      baselineMode: this.#baselineMode,
      // Nothing executed, so there is nothing to attribute. Null rather than an
      // empty report, which would read as "compared, and found nothing wrong".
      taskAttribution: null,
      question: outcome === 'needs-clarification' ? reason : null,
      reason,
    };
  }

  /** Score, record and return. */
  #finish(
    request: RunRequest,
    decision: RoutingDecision,
    attempts: readonly RunAttempt[],
    escalations: readonly RunEscalation[],
    totalCost: number,
    end: {
      outcome: RunOutcome;
      reason: string;
      question?: string | null;
      validation?: ValidationReport | undefined;
    },
  ): RunResult {
    const last = attempts[attempts.length - 1];
    const taskOutcome = this.#toTaskOutcome(request, attempts, totalCost, end);
    const score = this.#outcomes.score(taskOutcome);

    // What the model is answerable for, which is not the same as what was
    // observed. A check that was already failing is a fact about the repository;
    // scoring the model against it marks it down for damage it did not do, and
    // -- worse -- supplies the substantive evidence that admits the observation
    // at all. Learning and calibration both read this narrowed view; reporting
    // and telemetry keep the full one.
    const attributable = attributableEvidence(taskOutcome, last?.attemptAttribution ?? null);

    const learning = this.#learn(attributable, end.outcome, end.validation);

    return {
      requestId: request.requestId,
      outcome: end.outcome,
      decision,
      attempts,
      escalations,
      finalModelId: last?.modelId ?? null,
      totalCost,
      // Checked after the fact as well as before it. The projection refuses an
      // attempt that would not fit; nothing can stop one already running from
      // costing more than expected, and staying quiet about that would leave
      // the invoice to say it instead.
      overspend: this.#overspend(totalCost),
      score,
      // The last attempt's view of the whole task: every attempt compares
      // against the same task baseline, so the latest one carries the net
      // effect. Per-attempt blame stays on the attempts themselves.
      taskAttribution: last?.taskAttribution ?? null,
      learning,
      baselineMode: this.#baselineMode,
      // Computed once, here, and carried. Calibration scores predictions
      // against it too, and recomputing it inside telemetry would let the two
      // drift -- with the recorded explanation describing a decision the
      // learner never took.
      attributable,
      signals: taskOutcome,
      question: end.question ?? null,
      reason: end.reason,
    };
  }

  /** What was spent against the limit, when the limit was passed. */
  #overspend(totalCost: number): { limit: number; total: number } | null {
    const limit = this.#limits.maxTotalCost;
    if (limit === undefined || totalCost <= limit) return null;
    return { limit, total: totalCost };
  }

  /** Build the outcome record the score is computed from. */
  #toTaskOutcome(
    request: RunRequest,
    attempts: readonly RunAttempt[],
    totalCost: number,
    end: { outcome: RunOutcome; validation?: ValidationReport | undefined },
  ): TaskOutcome {
    const checks = checkResults(end.validation);

    return emptyOutcome(request.requestId, {
      taskType: request.features.task.taskType,
      scope: request.features.task.scope,
      primaryLanguage: request.features.repository.primaryLanguage,
      // Only what was actually checked. Everything else stays `null`, which
      // means "not evaluated" and contributes nothing to the score.
      syntaxValid: checks.syntax,
      lintPassed: checks.lint,
      buildPassed: checks.build,
      testsPassed: checks.tests,
      // Only explicit acceptance commands establish the task criteria.
      taskCriteriaMet: checks.acceptance,
      userCancelled: end.outcome === 'cancelled',
      escalationCount: attempts.filter((attempt) => attempt.viaEscalation).length,
      modelsUsed: [...new Set(attempts.map((attempt) => attempt.modelId))],
      totalCost,
      currency: request.policy.currency,
      totalLatencyMs: attempts.reduce((total, attempt) => total + attempt.durationMs, 0),
      failureType: attempts[attempts.length - 1]?.failureType ?? null,
      repaired:
        end.outcome === 'succeeded' &&
        attempts.slice(0, -1).some((attempt) => attempt.failedChecks.length > 0),
    });
  }

  /**
   * Record an observation, when there is an honest one to record.
   *
   * `observationFromOutcome` refuses anything that teaches nothing about a
   * single model — a cancelled run, an unevaluated one, a provider outage, or a
   * task that took more than one model to finish.
   */
  #learn(
    attributable: AttributableEvidence,
    outcome: RunOutcome,
    validation: ValidationReport | undefined,
  ): LearningRecord {
    // Failed checks are evidence too: negative learning is retained, and only
    // runs whose checks established nothing are refused.
    const verified =
      outcome !== 'unverified' &&
      validation?.evaluated === true &&
      verificationVerdict(validation) !== 'unverified';

    // Both halves come from the same narrowed view. Pairing a filtered score
    // with an unfiltered outcome would let `hasSubstantiveEvidence` read the
    // very verdict the filter removed, and admit the observation anyway.
    const eligibility: AdmissionReason = verified
      ? admissionReason(attributable.outcome, attributable.score)
      : 'unverified';

    if (this.#learned === undefined) {
      // Eligibility is still reported. "Learning is off" and "this taught
      // nothing" are different facts, and only one of them is about the run.
      return { eligibility, attempted: false, persisted: null };
    }
    if (eligibility !== 'admitted') return { eligibility, attempted: false, persisted: null };

    const observation = observationFromOutcome(attributable.outcome, attributable.score);
    if (observation === null) return { eligibility, attempted: false, persisted: null };

    // Whether it survives a restart is the store's to report, never inferred
    // from this call returning.
    const persisted = this.#learned.observe(observation, this.#clock.now());
    return { eligibility, attempted: true, persisted };
  }
}

/**
 * The briefing, as a single string for the adapter.
 *
 * `AgentExecutionRequest.priorAttemptSummary` is deliberately a string: the
 * adapter interface must not learn RoutePilot's internal handoff shape. This is
 * the one place the structure is flattened, and it stays a **summary** — file
 * names, what the failing checks printed and approaches already tried, never a
 * transcript (spec section 28).
 */
function summarise(handoff: ContextHandoff, failures: string | null): string {
  const lines = [handoff.instruction];

  if (handoff.previousAttempts.length > 0) {
    lines.push('', 'Previous attempts:', ...handoff.previousAttempts.map((line) => `- ${line}`));
  }
  if (handoff.filesChanged.length > 0) {
    lines.push('', `Already changed: ${handoff.filesChanged.join(', ')}`);
  }
  if (handoff.approachesTried.length > 0) {
    lines.push('', 'Already tried:', ...handoff.approachesTried.map((line) => `- ${line}`));
  }
  if (failures !== null) lines.push('', failures);

  return lines.join('\n');
}

/** Feed every event through a fresh monitor. */
function observeAll(events: readonly AgentEvent[], clock: Clock): ExecutionSignals {
  const monitor = new ExecutionMonitor({ clock });
  for (const event of events) monitor.observe(event);
  return monitor.signals();
}

/** Names of the checks that failed. */
function failedChecks(validation: ValidationReport | undefined): string[] {
  if (validation === undefined) return [];
  return validation.results
    .filter((result) => result.passed === false)
    .map((result) => result.check);
}

/** Per-dimension results, with `null` for anything that did not run. */
function checkResults(validation: ValidationReport | undefined): {
  syntax: boolean | null;
  lint: boolean | null;
  build: boolean | null;
  tests: boolean | null;
  acceptance: boolean | null;
} {
  return {
    syntax: checkVerdict(validation, 'syntax'),
    lint: checkVerdict(validation, 'lint'),
    build: checkVerdict(validation, 'build'),
    tests: checkVerdict(validation, 'tests'),
    // Every configured acceptance command must pass; any failure is decisive.
    // That is `checkVerdict`'s rule, which is why it is shared rather than
    // restated here.
    acceptance: checkVerdict(validation, 'acceptance'),
  };
}

/** Why a completed run could not be verified, in one clause. */
function describeUnverified(validation: ValidationReport | undefined): string {
  if (validation === undefined) return 'no validation was run';
  if (validation.plan.checks.length === 0) return 'the plan contained no checks';
  return `checks could not run: ${validation.skipped.join(', ')}`;
}

/** Narrow a run attempt to what the escalation engine consumes. */
function toExecutionAttempt(attempt: RunAttempt): ExecutionAttempt {
  return {
    modelId: attempt.modelId,
    // The escalation engine reads the tier and the model id; the provider is
    // carried for reporting and is not used to choose.
    providerId: attempt.modelId.split('/')[0] ?? '',
    tier: attempt.tier,
    succeeded: attempt.succeeded,
    ...(attempt.failureType === null ? {} : { failureType: attempt.failureType }),
    ...(attempt.failureReason === null ? {} : { failureReason: attempt.failureReason }),
    cost: attempt.cost,
    durationMs: attempt.durationMs,
    changedFiles: attempt.changedFiles,
    failedChecks: attempt.failedChecks,
  };
}

/** Re-exported so callers need one import for the run types. */
export type { FailureType };

/**
 * The router's own numbers for every candidate it evaluated.
 *
 * Escalation is offered these so that run-time target selection ranks on the
 * same basis as the plan-time projection: learned success probability and the
 * corrected expected total cost, rather than static priors and a sticker price.
 */
function projectionsOf(
  decision: RoutingDecision,
): ReadonlyMap<string, { successProbability: number; expectedTotalCost: number }> {
  return new Map(
    decision.evaluations.map((candidate) => [
      candidate.modelId,
      {
        successProbability: candidate.successProbability,
        expectedTotalCost: candidate.cost.expectedTotalToSuccess,
      },
    ]),
  );
}
