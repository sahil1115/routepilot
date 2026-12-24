/**
 * Failure classification (spec section 22).
 *
 * The most consequential judgement in RoutePilot. Escalation reads it to decide
 * whether a stronger model would help or whether more context, a retry or a
 * question is the answer (section 26); learning reads it to decide whether an
 * outcome says anything about a model at all (sections 22 and 38).
 *
 * Two rules. Environmental causes win: checks run in order of how conclusively
 * they explain the failure, so a test that failed because the database was
 * unreachable is `ENVIRONMENT_FAILURE` and the enquiry stops. And
 * `MODEL_WEAKNESS` requires positive evidence and is never a default -- it is
 * the only classification that updates beliefs about a model, so it must be
 * earned by repeated model-caused failures, edit churn, or validation the
 * model's own changes broke. Anything unexplained is `UNKNOWN`.
 */

import type { FailureType } from '../types/failure.js';
import { isModelAttributable } from '../types/failure.js';
import type {
  ClassificationEvidence,
  ExecutionSignals,
  FailureClassification,
} from '../types/execution.js';

/** Text patterns that identify a cause. Matched against error and check output. */
interface PatternRule {
  readonly failureType: FailureType;
  readonly rule: string;
  readonly reason: string;
  readonly patterns: readonly RegExp[];
}

/**
 * Context-limit signatures.
 *
 * Checked before anything else textual: a context overflow often surfaces
 * *as* a provider error, and misreading it as a provider outage would trigger
 * a pointless retry on the same oversized request.
 */
const CONTEXT_PATTERNS: readonly RegExp[] = [
  /context[ _-]?(length|window|limit)/i,
  /(maximum|max)[ _-]?(context|tokens)/i,
  /too many tokens/i,
  /prompt is too long/i,
  /exceeds? the (context|token) limit/i,
  /context_length_exceeded/i,
  /input length and `max_tokens` exceed/i,
];

/**
 * Budget signatures.
 *
 * Deliberately narrow, and matched against the adapter's own error summary
 * only. A bare "budget" is an ordinary English word that appears constantly in
 * the source and tests of anything financial; requiring it to sit beside an
 * exhaustion verb is what separates a report from a coincidence.
 */
const BUDGET_PATTERNS: readonly RegExp[] = [
  /budget.{0,20}(exceeded|exhausted|reached|remaining)/i,
  /(exceeded|exhausted|over).{0,20}budget/i,
  /spend(ing)? limit/i,
  /insufficient (credit|funds|balance|quota)/i,
  /quota (exceeded|exhausted)/i,
];

/**
 * A model the provider will not serve.
 *
 * Matched against the adapter's own error summary only. A tool that refuses a
 * model name says so precisely -- "it may not exist or you may not have access
 * to it" -- and that is the single most actionable message RoutePilot can pass
 * on. Classified as `UNKNOWN` it became "the failure could not be explained",
 * which is the opposite of true, and the run then retried the identical
 * impossible request before giving up.
 *
 * Validation output does not vote on this, for the reason it no longer votes on
 * budgets: a test suite knows nothing about which models an account can reach,
 * and its prose should not be able to imitate the claim.
 */
const MODEL_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /model.{0,60}(does ?n[o']t exist|not exist|is not available|unavailable|not found)/i,
  /(do|does) ?n[o']t have access to (it|this|that|the model)/i,
  /(unknown|invalid|unsupported) model/i,
  /model.{0,40}not (supported|recognis|recogniz)/i,
];

/**
 * Environment signatures.
 *
 * Deliberately broad. Misclassifying an environment failure as model weakness
 * corrupts learning permanently; misclassifying the reverse merely costs one
 * missed escalation.
 */
const ENVIRONMENT_PATTERNS: readonly RegExp[] = [
  /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EADDRINUSE|EACCES|EPERM|ENOSPC|EMFILE/,
  /connection (refused|reset|failed)/i,
  /could not connect|unable to connect|cannot connect/i,
  /(database|postgres|mysql|redis|mongo)\w*.{0,40}(unavailable|not running|refused|down)/i,
  /permission denied/i,
  /command not found|is not recognized as an internal or external command/i,
  /no such file or directory.{0,40}(node|python|java|go|cargo|docker)/i,
  /docker (daemon|desktop).{0,30}(not running|unavailable)/i,
  /out of memory|heap out of memory|OOM/i,
  /no space left on device/i,
  /network is unreachable|dns lookup failed/i,
  /could not start "/i,
];

/** Provider-side signatures. */
const PROVIDER_PATTERNS: readonly RegExp[] = [
  /\b(429|500|502|503|504)\b/,
  /rate[ _-]?limit/i,
  /overloaded|capacity|server error|service unavailable|bad gateway/i,
  /upstream (error|timeout)/i,
  /provider responded/i,
  /api (error|failure)/i,
  /authentication (failed|error)|invalid api key|unauthorized|401|403/i,
];

/** Signatures that the repository itself is broken, independent of the run. */
const REPOSITORY_PATTERNS: readonly RegExp[] = [
  /cannot find module '(?!\.)/i,
  /unmet peer dependency|dependency resolution failed/i,
  /merge conflict|<<<<<<< HEAD/,
  /corrupt(ed)? (repository|index|lockfile)/i,
];

/**
 * Signatures of a *run* exceeding its time limit.
 *
 * Deliberately narrow. A bare "timeout" appears in ordinary test output and
 * must not be mistaken for the run itself being cut short.
 */
const RUN_TIMEOUT_PATTERNS: readonly RegExp[] = [
  /did not finish within/i,
  /(run|execution|session|request) timed out/i,
  /exceeded (the )?(time|execution) limit/i,
  /ETIMEDOUT/,
];

/** Signatures of a flaky, rather than genuinely failing, test. */
const FLAKY_PATTERNS: readonly RegExp[] = [
  /flaky|intermittent/i,
  /timeout of \d+ ?ms exceeded/i,
  /test (timed out|timeout)/i,
  /retry(ing)? (the )?test/i,
];

/**
 * Signatures about the *world*, which attribution has no say over.
 *
 * A refused connection or an overloaded provider is what it is however the
 * repository looked beforehand, so these stay authoritative.
 */
const ENVIRONMENT_TEXT: PatternRule = {
  failureType: 'ENVIRONMENT_FAILURE',
  rule: 'text.environment',
  reason: 'the error names an environment or infrastructure problem',
  patterns: ENVIRONMENT_PATTERNS,
};

const PROVIDER_TEXT: PatternRule = {
  failureType: 'PROVIDER_FAILURE',
  rule: 'text.provider',
  reason: 'the error names a provider-side problem',
  patterns: PROVIDER_PATTERNS,
};

/**
 * The repository signature, held back so attribution can contradict it.
 *
 * It used to sit in the loop above and therefore ran *before* any baseline was
 * consulted — a second route around attribution. "Cannot find module 'x'" is a
 * repository problem when the dependency was always missing, and the model's
 * doing when the model deleted it, and the text is identical either way. Proof
 * that this attempt broke a check that was passing outranks the wording.
 */
const REPOSITORY_TEXT: PatternRule = {
  failureType: 'REPOSITORY_PROBLEM',
  rule: 'text.repository',
  reason: 'the error names a pre-existing repository problem',
  patterns: REPOSITORY_PATTERNS,
};

/** Options for {@link FailureClassifier}. */
export interface FailureClassifierOptions {
  /** Ambiguity at or above which a failure is attributed to an unclear request. */
  readonly ambiguityThreshold?: number | undefined;
  /** Consecutive tool failures needed before model weakness is considered. */
  readonly modelWeaknessToolFailures?: number | undefined;
  /** Edits to one file needed before churn counts as evidence. */
  readonly modelWeaknessEditChurn?: number | undefined;
}

const DEFAULTS = {
  ambiguityThreshold: 0.7,
  modelWeaknessToolFailures: 3,
  modelWeaknessEditChurn: 4,
};

/**
 * Options with every default applied.
 *
 * Declared explicitly rather than as `Required<FailureClassifierOptions>`,
 * because the option fields carry an explicit `| undefined` that `Required`
 * does not strip.
 */
interface ResolvedOptions {
  readonly ambiguityThreshold: number;
  readonly modelWeaknessToolFailures: number;
  readonly modelWeaknessEditChurn: number;
}

/** Classifies why a run failed. */
export class FailureClassifier {
  readonly #options: ResolvedOptions;

  constructor(options: FailureClassifierOptions = {}) {
    this.#options = {
      ambiguityThreshold: options.ambiguityThreshold ?? DEFAULTS.ambiguityThreshold,
      modelWeaknessToolFailures:
        options.modelWeaknessToolFailures ?? DEFAULTS.modelWeaknessToolFailures,
      modelWeaknessEditChurn: options.modelWeaknessEditChurn ?? DEFAULTS.modelWeaknessEditChurn,
    };
  }

  /** Classify a failure from everything observed. */
  classify(evidence: ClassificationEvidence): FailureClassification {
    const { signals } = evidence;
    const text = gatherText(evidence);
    // What the agent's own tool said about how the run ended. Limits, timeouts
    // and provider trouble are read from here alone. A check's output is prose
    // about the *project*: a web service's failing test says "expected 200,
    // got 500", and reading that as a provider outage retried the same model
    // without telling it anything, and never escalated.
    const reported = evidence.adapterErrorSummary ?? '';

    // 1. The user stopped it. Nothing else needs explaining, and this must
    //    never be read as a negative signal about the model (spec section 32).
    if (signals.cancelled || evidence.adapterFailureType === 'USER_CANCELLED') {
      return build('USER_CANCELLED', 1, 'the user cancelled the run', ['signal.cancelled']);
    }

    // 2. Budget — but only where budgets are actually reported.
    //
    //    This matched `/budget/i` against *every* failed check's output, which
    //    includes up to `MAX_OUTPUT` characters of test results. A repository
    //    with a test named "budget calculations should round cents" therefore
    //    reported its failing suite as an exhausted budget, and since
    //    `BUDGET_EXCEEDED` stops the run outright that was not a mislabel but a
    //    halt. Spending is something the adapter and the runner know about;
    //    a test suite does not, so its output no longer votes on it.
    if (evidence.adapterFailureType === 'BUDGET_EXCEEDED' || matches(reported, BUDGET_PATTERNS)) {
      return build('BUDGET_EXCEEDED', 0.95, 'the run stopped because a budget was exhausted', [
        'signal.budget',
      ]);
    }

    // 3. Context overflow, checked before provider errors because it commonly
    //    arrives dressed as one. Retrying the same oversized request would fail
    //    identically; the answer is compaction or a larger window
    //    (spec section 26).
    if (evidence.adapterFailureType === 'CONTEXT_LIMIT' || matches(reported, CONTEXT_PATTERNS)) {
      return build('CONTEXT_LIMIT', 0.9, 'the request exceeded the model context window', [
        'text.context-limit',
      ]);
    }

    // 4. Timeout — but only a *run* timeout.
    //
    //    Matching "timeout" anywhere would misread "Timeout of 5000ms exceeded"
    //    from a single slow unit test as the whole run timing out. Test
    //    frameworks print that constantly, and the two call for opposite
    //    responses: a run timeout means try something faster, a slow test means
    //    look at the test.
    if (evidence.adapterFailureType === 'TIMEOUT' || matches(reported, RUN_TIMEOUT_PATTERNS)) {
      return build('TIMEOUT', 0.85, 'the run did not finish within its time limit', [
        'signal.timeout',
      ]);
    }

    // 5. Whatever the adapter already established about environment or
    //    provider trouble is authoritative — it was closer to the failure.
    if (
      evidence.adapterFailureType === 'ENVIRONMENT_FAILURE' ||
      evidence.adapterFailureType === 'PROVIDER_FAILURE'
    ) {
      return build(
        evidence.adapterFailureType,
        0.9,
        evidence.adapterFailureType === 'ENVIRONMENT_FAILURE'
          ? 'the agent could not run in this environment'
          : 'the provider failed to serve the request',
        ['adapter.reported'],
      );
    }

    // 5b. A model the provider will not serve. The adapter names it exactly, so
    //     passing that on beats any inference -- and retrying it, which is what
    //     `UNKNOWN` led to, cannot succeed however many times it is tried.
    if (matches(reported, MODEL_UNAVAILABLE_PATTERNS)) {
      return build('PROVIDER_FAILURE', 0.9, 'the provider will not serve the selected model', [
        'text.model-unavailable',
      ]);
    }

    // 6. Textual signatures about the world. The environment is the one cause a
    //    check can report as well as the agent: a suite that cannot reach its
    //    database says so. The repository signature waits until attribution has
    //    been consulted.
    if (matches(text, ENVIRONMENT_TEXT.patterns)) return fromText(ENVIRONMENT_TEXT);
    if (matches(reported, PROVIDER_TEXT.patterns)) return fromText(PROVIDER_TEXT);

    // What this attempt is answerable for, and the evidence that it is. Both
    // are needed before either repository verdict below, because "the check was
    // already red" is the weakest claim in this file and must not outrank
    // positive evidence pointing at the model.
    const prior = priorState(evidence);
    const weakness = this.#modelWeaknessEvidence(signals, evidence, prior);

    // 7a. A repository signature in the text, unless this attempt is *proven*
    //     to have broken something that was passing. "Cannot find module" reads
    //     the same whether the dependency was always absent or the model
    //     removed it, and only the comparison can tell those apart.
    //
    //     It also yields to a failed acceptance criterion. A criterion is the
    //     user's own statement of what "done" means, and a pattern matched in
    //     some other check's output is weaker evidence than that -- reporting
    //     "fix your repository first" when the thing that failed is the check
    //     they wrote to judge the task is the same masking that rule 7b avoids.
    //
    //     It does *not* yield to tool churn or repeated failures, which a broken
    //     repository plausibly causes rather than being excused by.
    if (
      !prior.newRegression &&
      evidence.brokenDuringTask !== true &&
      !validationCheckFailed(evidence, 'acceptance') &&
      matches(text, REPOSITORY_TEXT.patterns)
    ) {
      return fromText(REPOSITORY_TEXT);
    }

    // 7b. Everything failing here was already failing, and nothing else points
    //     at the model. The second half matters: an unmet acceptance criterion
    //     or a model visibly flailing is independent evidence, and letting an
    //     inherited failure mask it is how "the model did not do the task"
    //     became "your repository is broken, fix it yourself".
    if (prior.preexistingOnly && weakness.length === 0 && validationFailed(evidence)) {
      return build(
        'REPOSITORY_PROBLEM',
        0.85,
        'validation was already failing before the run, so the run did not cause it',
        ['signal.pre-existing-failure'],
      );
    }

    // 8. Flaky tests must not trigger escalation (spec section 26).
    if (validationCheckFailed(evidence, 'tests') && matches(text, FLAKY_PATTERNS)) {
      return build('FLAKY_TEST', 0.7, 'the failing test looks flaky rather than broken', [
        'text.flaky',
      ]);
    }

    // 9. An unclear request is the user's to resolve, not a stronger model's.
    if (
      evidence.taskAmbiguity !== undefined &&
      evidence.taskAmbiguity >= this.#options.ambiguityThreshold
    ) {
      return build(
        'USER_AMBIGUITY',
        0.65,
        `the task was highly ambiguous (${percent(evidence.taskAmbiguity)}), so the request itself is the likeliest problem`,
        ['signal.ambiguity'],
      );
    }

    // 10. Model weakness — only with positive evidence.
    if (weakness.length > 0) {
      return build(
        'MODEL_WEAKNESS',
        weakness.length >= 2 ? 0.75 : 0.6,
        `the model repeatedly failed to make progress: ${weakness.map((w) => w.reason).join('; ')}`,
        weakness.map((w) => w.rule),
      );
    }

    // 11. A tool failed and nothing above explains why.
    if (signals.toolFailures > 0 || signals.terminalFailures > 0) {
      return build(
        'TOOL_FAILURE',
        0.5,
        'a tool or command failed, with no clearer cause identified',
        ['signal.tool-failure'],
      );
    }

    // 12. Validation failed but nothing indicates why.
    if (validationFailed(evidence)) {
      return build('UNKNOWN', 0.4, 'validation failed, but the cause could not be identified', [
        'signal.validation-failed',
      ]);
    }

    // 13. Honestly unknown. Better than a guess that would corrupt learning.
    return build('UNKNOWN', 0.3, 'the run failed for reasons that could not be identified', []);
  }

  /**
   * Positive evidence that the *model* is the problem.
   *
   * Every item here describes the model doing something ineffective, not the
   * world being uncooperative.
   */
  #modelWeaknessEvidence(
    signals: ExecutionSignals,
    evidence: ClassificationEvidence,
    prior: PriorState,
  ): { rule: string; reason: string }[] {
    const found: { rule: string; reason: string }[] = [];

    if (validationCheckFailed(evidence, 'acceptance')) {
      found.push({
        rule: 'weakness.acceptance-failed',
        reason: 'the configured task acceptance criteria failed',
      });
    }

    if (signals.maxConsecutiveToolFailures >= this.#options.modelWeaknessToolFailures) {
      found.push({
        rule: 'weakness.consecutive-tool-failures',
        reason: `${String(signals.maxConsecutiveToolFailures)} consecutive tool failures`,
      });
    }

    if (signals.maxEditsToOneFile >= this.#options.modelWeaknessEditChurn) {
      found.push({
        rule: 'weakness.edit-churn',
        reason: `one file rewritten ${String(signals.maxEditsToOneFile)} times`,
      });
    }

    // The run changed code and the change does not build, pass tests or even
    // parse, and the repository was fine beforehand. That is the model's doing.
    //
    // `syntax` was added in Phase 25 alongside post-failure validation: a failed
    // attempt now gets a syntax-only check, and without syntax here that
    // evidence would have had no rule to feed. `changedFiles` is consulted
    // beside `signals.fileChanges` because the two disagree when an agent
    // reports edits it never emitted events for.
    const changed = signals.fileChanges > 0 || (evidence.changedFiles?.length ?? 0) > 0;

    // Requires a *proven* new failure, not merely the absence of a claim that
    // the repository was broken. The guard used to be `!== true`, which an
    // unstated baseline satisfied -- so with nothing observed at all, every
    // failing check after a run became the model's fault. The reason string
    // says "was passing before", and now something has actually checked.
    if (changed && prior.newRegression) {
      found.push({
        rule: 'weakness.broke-validation',
        reason: 'the changes it made fail validation that was passing before',
      });
    } else if (evidence.brokenDuringTask === true && validationFailed(evidence)) {
      // Inherited from an earlier attempt, not from the repository. This one was
      // told what was failing and did not repair it. Calling that a repository
      // problem told the user their code had been broken before the run.
      found.push({
        rule: 'weakness.left-broken',
        reason: 'it did not repair what an earlier attempt in this run had broken',
      });
    }

    return found;
  }
}

/**
 * What is known about the state this attempt began in.
 *
 * Both fields are claims that something was *established*, so the unknown case
 * is `false` for each rather than a third value: a rule asking "did this attempt
 * break something" and a rule asking "was everything already broken" both get
 * "no" when nobody looked, and neither fires. That is the honest answer, and it
 * is what stops an unobserved baseline reading as a healthy one.
 */
interface PriorState {
  /** A check that was passing before this attempt is failing now. */
  readonly newRegression: boolean;
  /** Something is failing, and every comparable failure pre-dates the attempt. */
  readonly preexistingOnly: boolean;
}

/**
 * Resolve the comparison and the caller's own statement into one view.
 *
 * The explicit boolean wins. A caller that knows the answer is more
 * authoritative than a comparison which may have established nothing, and an
 * always-supplied "unknown" report must not be able to shadow it.
 */
function priorState(evidence: ClassificationEvidence): PriorState {
  const stated = evidence.repositoryBrokenBeforeRun;

  if (stated !== undefined) {
    const failed = validationFailed(evidence);
    // "Known healthy, and something is failing now" is a new failure by
    // definition; "known broken" makes every failure inherited. Neither is per
    // check, which is precisely why the structured report is preferred when no
    // one has stated anything.
    return { newRegression: !stated && failed, preexistingOnly: stated && failed };
  }

  const attribution = evidence.attribution;
  if (attribution === undefined) return { newRegression: false, preexistingOnly: false };

  return {
    newRegression: attribution.newRegression,
    preexistingOnly: attribution.preexistingOnly,
  };
}

/** Assemble every piece of text worth pattern-matching. */
function gatherText(evidence: ClassificationEvidence): string {
  const parts: string[] = [];
  if (evidence.adapterErrorSummary !== undefined) parts.push(evidence.adapterErrorSummary);

  for (const result of evidence.validation?.results ?? []) {
    if (result.passed === false) {
      parts.push(result.summary);
      if (result.output !== undefined) parts.push(result.output);
    }
  }

  return parts.join('\n');
}

function validationFailed(evidence: ClassificationEvidence): boolean {
  return evidence.validation?.results.some((result) => result.passed === false) === true;
}

function validationCheckFailed(
  evidence: ClassificationEvidence,
  check: 'build' | 'tests' | 'lint' | 'syntax' | 'diagnostics' | 'acceptance',
): boolean {
  return (
    evidence.validation?.results.some(
      (result) => result.check === check && result.passed === false,
    ) === true
  );
}

function fromText(rule: PatternRule): FailureClassification {
  return build(rule.failureType, 0.8, rule.reason, [rule.rule]);
}

function matches(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function build(
  failureType: FailureType,
  confidence: number,
  reason: string,
  signals: readonly string[],
): FailureClassification {
  return {
    failureType,
    confidence,
    reason,
    signals,
    modelAttributable: isModelAttributable(failureType),
  };
}

function percent(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}
