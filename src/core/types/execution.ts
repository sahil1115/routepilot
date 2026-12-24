/**
 * Execution observation types (spec sections 21, 22, 23 and 30).
 *
 * The through-line: **an interruption is not a verdict on the model.** A
 * database being down, a provider outage, a flaky test, a context overflow and
 * a user pressing cancel all end a run, and none of them says anything about
 * whether the model was capable. These types keep those distinctions
 * structurally, so later phases cannot collapse them by accident.
 */

import type { AgentEvent, TokenUsage } from './agent.js';
import type { FailureType } from './failure.js';

/** What was observed while a run executed (spec section 21). */
export interface ExecutionSignals {
  readonly events: number;
  readonly assistantMessages: number;

  readonly toolCalls: number;
  readonly toolFailures: number;
  /** Longest run of back-to-back failing tool calls. */
  readonly maxConsecutiveToolFailures: number;
  /** Failing tool calls at the moment observation stopped. */
  readonly consecutiveToolFailures: number;

  readonly terminalCommands: number;
  readonly terminalFailures: number;

  readonly fileChanges: number;
  readonly distinctFilesChanged: number;
  /** Files edited more than once — a proxy for churn. */
  readonly repeatedlyEditedFiles: number;
  readonly maxEditsToOneFile: number;

  readonly errorEvents: number;
  readonly cancelled: boolean;
  readonly completed: boolean;

  /**
   * Milliseconds since the last observable progress.
   *
   * Progress means a successful tool result, a file change or a completed
   * command — not merely another assistant message. A model narrating without
   * changing anything is precisely the case this is meant to catch.
   */
  readonly millisecondsWithoutProgress: number;
  /** Total wall-clock duration observed. */
  readonly durationMs: number;

  readonly usage: TokenUsage | null;
}

/** How severe an episode of struggle is. */
export const STRUGGLE_LEVELS = ['none', 'mild', 'moderate', 'severe'] as const;

/** How severe an episode of struggle is. */
export type StruggleLevel = (typeof STRUGGLE_LEVELS)[number];

/** One named signal that contributed to a struggle score. */
export interface StruggleContribution {
  /** Stable rule id. */
  readonly rule: string;
  /** Weight contributed, in [0, 1]. */
  readonly weight: number;
  /** Human-readable justification. */
  readonly reason: string;
  /**
   * Whether this contribution implicates the *model*.
   *
   * Environment and provider trouble raise overall struggle — the run really is
   * going badly — but must never raise the model-attributable score, because
   * only that score may inform escalation or learning
   * (spec sections 22, 23 and 38).
   */
  readonly modelAttributable: boolean;
}

/** The result of scoring struggle (spec section 23). */
export interface StruggleAssessment {
  /** Overall struggle in [0, 1]: how badly the run is going, whatever the cause. */
  readonly score: number;
  /**
   * Struggle in [0, 1] attributable to the model.
   *
   * This is the number escalation and learning may use. It excludes everything
   * caused by the environment, the provider or the user.
   */
  readonly modelAttributableScore: number;
  readonly level: StruggleLevel;
  readonly contributions: readonly StruggleContribution[];
}

/** A check the validation engine can run (spec section 30). */
export const VALIDATION_CHECKS = [
  'syntax',
  'lint',
  'build',
  'tests',
  'diagnostics',
  'acceptance',
] as const;

/** Independent of whether the adapter finished its execution. */
export type VerificationVerdict = 'verified' | 'unverified' | 'failed';

/** Whether the pre-execution state of the workspace is observed. */
export const BASELINE_MODES = ['observe', 'skip'] as const;

/**
 * Whether the pre-execution state of the workspace is observed.
 *
 * `observe` runs the comparable regression checks *before* the agent executes,
 * so a failure that already existed can be told from one the run introduced.
 * It costs one extra pass of the workspace's own checks and no model spend.
 *
 * `skip` runs nothing beforehand. That is not the same as a healthy
 * repository — it leaves the baseline **unknown**, and the honest consequence
 * is that no failure can be attributed to the model with confidence.
 */
export type BaselineMode = (typeof BASELINE_MODES)[number];

/** A check the validation engine can run. */
export type ValidationCheck = (typeof VALIDATION_CHECKS)[number];

/** What validation to run, and why. */
export interface ValidationPlan {
  readonly checks: readonly ValidationCheck[];
  /** Why this plan was chosen, for explanation. */
  readonly rationale: string;
}

/** The outcome of one check. */
export interface ValidationCheckResult {
  readonly check: ValidationCheck;
  /**
   * Whether the check passed.
   *
   * `null` means the check could not be run — no command was configured, or the
   * tool was missing. Not the same as passing, and not the same as failing.
   */
  readonly passed: boolean | null;
  /** Short, redacted summary of what happened. */
  readonly summary: string;
  /** The command, as a person would type it, when one is known. */
  readonly command?: string | undefined;
  /** Exit code, when a command was run. */
  readonly exitCode?: number | undefined;
  /**
   * Captured output, shortened. Used for classification and to tell the next
   * attempt what failed; never stored.
   */
  readonly output?: string | undefined;
  readonly durationMs: number;
}

/** The result of running a validation plan. */
export interface ValidationReport {
  readonly plan: ValidationPlan;
  readonly results: readonly ValidationCheckResult[];
  /**
   * True when every check that ran passed. Checks that could not run do not
   * count — so this is `true` for a report where **nothing ran at all**.
   *
   * Read it together with {@link ValidationReport.evaluated}. On its own it
   * answers "did anything fail", which is not the same question as "did
   * anything pass", and treating it as the second is how an unvalidated run
   * came to be reported as a success.
   */
  readonly passed: boolean;
  /**
   * Whether any check actually produced a verdict.
   *
   * False when the plan was empty, or when every check was skipped because no
   * command was configured or the tool could not be started. A caller deciding
   * whether a task succeeded must require this; `passed` alone cannot
   * distinguish "everything passed" from "nothing was checked".
   */
  readonly evaluated: boolean;
  /** Checks that could not be run at all. */
  readonly skipped: readonly ValidationCheck[];
}

/** How one check's result relates to the same check before the run. */
export const CHECK_ATTRIBUTIONS = [
  /** Green before, green after. */
  'unchanged-pass',
  /** Green before, failing after. The attempt did this. */
  'new-failure',
  /**
   * Failing before, and failing now.
   *
   * Claims only that: the check was already red and no *additional* damage to
   * it was established. Comparison is per check command, not per test identity,
   * so a suite that failed one test before and five now reads the same as one
   * that failed the identical test twice. It is evidence that blame cannot be
   * assigned here, not proof that nothing changed underneath.
   */
  'preexisting-failure',
  /** Failing before, green after. The attempt repaired it. */
  'failure-resolved',
  /** Nothing established what it looked like beforehand. */
  'unknown-baseline',
  /** Nothing to compare: it did not run after, or it is an acceptance check. */
  'not-comparable',
] as const;

/** How one check's result relates to the same check before the run. */
export type CheckAttribution = (typeof CHECK_ATTRIBUTIONS)[number];

/** One check, before and after. */
export interface CheckComparison {
  readonly check: ValidationCheck;
  /** Verdict before the run. `null` means nothing established it. */
  readonly baseline: boolean | null;
  /** Verdict after the run. `null` means it did not produce one. */
  readonly after: boolean | null;
  readonly attribution: CheckAttribution;
}

/**
 * What this attempt can and cannot be held responsible for.
 *
 * Four separate questions, deliberately not one `success` boolean: a caller
 * deciding whether to escalate, whether to learn, and what to tell the user is
 * asking three different things, and overloading one flag with all of them is
 * how they came to disagree.
 */
export interface AttributionReport {
  /** Whether anything was established about the pre-run state at all. */
  readonly baselineObserved: boolean;
  /** Every comparable check, in the order the plans named them. */
  readonly comparisons: readonly CheckComparison[];
  /** A check that was passing before this attempt is failing now. */
  readonly newRegression: boolean;
  /**
   * Something is failing, and every comparable failure pre-dates the attempt.
   *
   * False when nothing failed — "nothing is wrong" is not the same claim as
   * "what is wrong was already wrong".
   */
  readonly preexistingOnly: boolean;
  /** A check is failing and nothing established whether it was failing before. */
  readonly unknownAttribution: boolean;
  /**
   * A configured acceptance criterion is failing after the attempt.
   *
   * `false` means **no failure was observed**, which is not the same as
   * satisfied: with no criteria configured, or with one that could not run,
   * nothing was established either way. A caller asking whether the task was
   * actually done must read the tri-state `checkVerdict(report, 'acceptance')`,
   * where `null` says so; this flag only ever reports a definite failure.
   */
  readonly acceptanceFailed: boolean;
}

/** Everything the failure classifier is allowed to look at. */
export interface ClassificationEvidence {
  readonly signals: ExecutionSignals;
  /** The adapter's own view of how the run ended. */
  readonly adapterFailureType?: FailureType | undefined;
  readonly adapterErrorSummary?: string | undefined;
  /** Validation run after execution, when any was run. */
  readonly validation?: ValidationReport | undefined;
  /**
   * Files the agent reported changing.
   *
   * Self-reported by the agent's event stream, not observed on disk, so it is
   * evidence about intent rather than proof of damage. It is still the
   * difference between "the model edited eleven files and left the build
   * broken" and "the provider returned 503 before anything happened" — and
   * without it a failed run is classified from a single adapter string.
   */
  readonly changedFiles?: readonly string[] | undefined;
  /** How ambiguous the task was, in [0, 1] (from the classifier). */
  readonly taskAmbiguity?: number | undefined;
  /**
   * How this attempt's checks compare with the state it began in.
   *
   * The structured answer, and the one the rules below prefer. It distinguishes
   * a failure this attempt introduced from one it inherited, per check, which a
   * single boolean cannot — a repository can be red beforehand *and* have
   * something newly broken in it.
   */
  readonly attribution?: AttributionReport | undefined;
  /**
   * Whether a check that passed when the *task* began is failing now, whichever
   * attempt broke it. Then nothing failing here is the repository's own doing.
   */
  readonly brokenDuringTask?: boolean | undefined;
  /**
   * Whether the repository already failed validation *before* the run, stated
   * by the caller rather than compared.
   *
   * Coarse, and kept for callers that know the answer without having observed
   * it. It **wins over {@link ClassificationEvidence.attribution}**: a caller
   * who states the truth must not be shadowed by an always-supplied comparison
   * that established nothing.
   *
   * Absent means "not stated", which is not `false`. With neither this nor an
   * attribution that established anything, the prior state is unknown — and
   * unknown never reads as healthy.
   */
  readonly repositoryBrokenBeforeRun?: boolean | undefined;
}

/** A classified failure, with its reasoning (spec section 22). */
export interface FailureClassification {
  readonly failureType: FailureType;
  /** Confidence in the classification, in [0, 1]. */
  readonly confidence: number;
  /** Why this classification was chosen. */
  readonly reason: string;
  /** Every rule that fired, best first. */
  readonly signals: readonly string[];
  /**
   * Whether this failure may update beliefs about the model's ability.
   *
   * True only for `MODEL_WEAKNESS`. Mirrors
   * {@link import('./failure.js').isModelAttributable} so consumers cannot
   * forget to check.
   */
  readonly modelAttributable: boolean;
}

/** A normalised event with the moment it was observed. */
export interface ObservedEvent {
  readonly event: AgentEvent;
  readonly observedAt: number;
}
