/**
 * Telling a failure the run caused from one it inherited.
 *
 * Validation answers "is this check green". That is not the question anyone
 * actually has after a run — which is "did *this attempt* make things worse" —
 * and the two only coincide in a repository that was green to begin with.
 * RoutePilot assumed that coincidence for seven phases, and the cost was not a
 * mislabelled status: `MODEL_WEAKNESS` is the only model-attributable failure
 * type, so an inherited red suite bought an escalation and trained the router
 * downwards against a model that had done nothing wrong.
 *
 * So the comparison is per check, and it keeps six answers rather than a
 * boolean. A repository can be red beforehand *and* have something newly broken
 * in it, and a summary that collapses those into "the repository was broken"
 * would excuse the regression — the same defect wearing the opposite sign.
 *
 * ## Acceptance criteria are not compared
 *
 * A criterion describes the task being asked for, so it is *expected* to fail
 * beforehand: "fix the login bug" ships a check that proves the bug is there,
 * and `FAIL -> PASS` is the whole point. Comparing it against a baseline would
 * read the evidence of success as a regression. Acceptance is reported as
 * {@link CHECK_ATTRIBUTIONS `not-comparable`} and carried separately on
 * {@link AttributionReport.acceptanceFailed}, because "the task was not done"
 * and "the repository got worse" are different failures with different answers.
 */

import type {
  AttributionReport,
  CheckAttribution,
  CheckComparison,
  ValidationCheck,
  ValidationReport,
} from '../types/execution.js';

// Re-exported so callers reach the vocabulary and the comparison through one
// import. The types live in `types/execution.ts` beside `ValidationReport`,
// because `types/run.ts` has to name them and a types module must not depend
// on an implementation one.
export type { AttributionReport, CheckAttribution, CheckComparison };
export { CHECK_ATTRIBUTIONS } from '../types/execution.js';
import { checkVerdict } from './validation.js';

/**
 * Compare what the checks say now against what they said beforehand.
 *
 * Both reports may be absent. An absent baseline does not make the run look
 * clean — it makes every observed failure `unknown-baseline`, which blocks
 * blame rather than conferring it.
 */
export function compareValidation(
  baseline: ValidationReport | undefined,
  after: ValidationReport | undefined,
): AttributionReport {
  const comparisons = checksOf(baseline, after).map((check) =>
    compareCheck(check, checkVerdict(baseline, check), checkVerdict(after, check)),
  );

  const failedAfter = comparisons.filter((entry) => entry.after === false);
  const comparableFailures = failedAfter.filter((entry) => entry.check !== 'acceptance');

  return {
    baselineObserved: baseline !== undefined && baseline.evaluated,
    comparisons,
    newRegression: comparisons.some((entry) => entry.attribution === 'new-failure'),
    // Requires at least one failure: with nothing failing there is no
    // attribution to make, and reporting `true` would assert that whatever is
    // wrong pre-dates the run when nothing is wrong at all.
    preexistingOnly:
      comparableFailures.length > 0 &&
      comparableFailures.every((entry) => entry.attribution === 'preexisting-failure'),
    unknownAttribution: comparableFailures.some(
      (entry) => entry.attribution === 'unknown-baseline',
    ),
    acceptanceFailed: failedAfter.some((entry) => entry.check === 'acceptance'),
  };
}

/** Checks either plan named, in a stable order, without duplicates. */
function checksOf(
  baseline: ValidationReport | undefined,
  after: ValidationReport | undefined,
): ValidationCheck[] {
  return [...new Set([...(baseline?.plan.checks ?? []), ...(after?.plan.checks ?? [])])];
}

function compareCheck(
  check: ValidationCheck,
  baseline: boolean | null,
  after: boolean | null,
): CheckComparison {
  return { check, baseline, after, attribution: attributionOf(check, baseline, after) };
}

function attributionOf(
  check: ValidationCheck,
  baseline: boolean | null,
  after: boolean | null,
): CheckAttribution {
  // Acceptance is excluded before anything else is considered, so that no later
  // rule can accidentally read a criterion's expected prior failure as history.
  if (check === 'acceptance') return 'not-comparable';
  // It produced no verdict now, so there is nothing to attribute either way.
  if (after === null) return 'not-comparable';
  if (baseline === null) return 'unknown-baseline';

  if (baseline) return after ? 'unchanged-pass' : 'new-failure';
  return after ? 'failure-resolved' : 'preexisting-failure';
}
