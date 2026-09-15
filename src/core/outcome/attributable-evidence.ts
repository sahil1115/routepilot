/**
 * The run as evidence about the *model*, rather than about the repository.
 *
 * Correct classification is not enough to make learning correct, which is the
 * subtler half of the attribution defect. {@link OutcomeRecorder.score} sums
 * every dimension that produced a verdict, while `modelAttributable` gates the
 * whole score at once — so a single attributable failure admits the *rest* of
 * the outcome along with it:
 *
 * ```
 * syntax   PASS -> FAIL   attributable   weight 0.10
 * tests    FAIL -> FAIL   inherited      weight 0.30
 *
 * score 0, evidence 0.40  ->  admitted, and the model is marked down for a
 *                             suite that was red before it started
 * ```
 *
 * The inherited failure does the work twice over: it drags the score to zero
 * *and* supplies the substantive-check evidence that lets the observation
 * through. On its own the real damage is worth 0.10, which fails both the
 * evidence floor and the substantive gate.
 *
 * So learning and calibration are given a filtered view, while
 * {@link TaskOutcome} itself is left alone — what validation observed is a fact
 * worth reporting and storing, and only the *target* should be narrowed.
 */

import type { AttributionReport, ValidationCheck } from '../types/execution.js';
import type { AttributableEvidence, TaskOutcome } from '../types/outcome.js';
import { OutcomeRecorder } from './outcome-recorder.js';

/** The scored dimensions that come from a comparable check. */
type ComparableDimension = 'syntaxValid' | 'lintPassed' | 'buildPassed' | 'testsPassed';

/** Which check stands behind each scored dimension. */
const DIMENSION_CHECKS = [
  ['syntaxValid', 'syntax'],
  ['lintPassed', 'lint'],
  ['buildPassed', 'build'],
  ['testsPassed', 'tests'],
] as const satisfies readonly (readonly [ComparableDimension, ValidationCheck])[];

/** Attributions that mean a failure cannot be laid at this attempt's door. */
const UNATTRIBUTABLE = new Set(['preexisting-failure', 'unknown-baseline']);

/**
 * Narrow an outcome to what this attempt is answerable for.
 *
 * Three rules, and the second is the one that is easy to get wrong:
 *
 * - A **failing** check whose attribution is inherited or unknown becomes
 *   `null` — not evaluated, which is what it is as evidence about the model.
 * - A **passing** check always counts, baseline or no baseline. `unknown-baseline`
 *   covers checks that passed after the run too, and a pass needs no prior state
 *   to be a pass. Excluding those would delete every positive signal under
 *   `baseline: "skip"` and silently switch learning off.
 * - **Acceptance is never filtered.** It is not compared against a baseline at
 *   all, and a criterion that fails after the attempt is attributable whether or
 *   not it also failed before — that is the model not doing what was asked.
 *
 * Excluded dimensions stay in the evidence *denominator*, because
 * {@link OutcomeRecorder.score} accumulates `totalWeight` over every dimension
 * regardless. Dropping them from the table instead would turn 0.10 evidence
 * into 1.0 and wave the result straight past the floor meant to catch it.
 */
export function attributableEvidence(
  outcome: TaskOutcome,
  attribution: AttributionReport | null,
): AttributableEvidence {
  const narrowed = attribution === null ? outcome : narrow(outcome, attribution);

  return { outcome: narrowed, score: new OutcomeRecorder().score(narrowed) };
}

function narrow(outcome: TaskOutcome, attribution: AttributionReport): TaskOutcome {
  const excluded: Partial<Record<ComparableDimension, null>> = {};

  for (const [dimension, check] of DIMENSION_CHECKS) {
    if (outcome[dimension] !== false) continue;

    const comparison = attribution.comparisons.find((entry) => entry.check === check);
    // No comparison for a failing check means nothing established whether this
    // attempt caused it, which is the same position as an unknown baseline.
    if (comparison === undefined || UNATTRIBUTABLE.has(comparison.attribution)) {
      excluded[dimension] = null;
    }
  }

  return { ...outcome, ...excluded };
}
