/**
 * Classification being right does not make learning right.
 *
 * `OutcomeRecorder.score` sums every dimension that produced a verdict, while
 * `modelAttributable` gates the whole score at once. So one attributable
 * failure used to drag the *rest* of the outcome in with it — and the inherited
 * failure did the damage twice, once by pulling the score to zero and once by
 * supplying the substantive evidence that let the observation through.
 */

import { describe, expect, it } from 'vitest';

import type { AttributionReport, CheckAttribution } from '../types/execution.js';
import { MINIMUM_EVIDENCE, hasSubstantiveEvidence } from '../learning/success-model.js';
import { observationFromOutcome } from '../learning/success-model.js';
import { emptyOutcome } from './outcome-recorder.js';
import { attributableEvidence } from './attributable-evidence.js';

/** An attribution report naming one verdict per check. */
function attribution(checks: Record<string, CheckAttribution>): AttributionReport {
  return {
    baselineObserved: true,
    comparisons: Object.entries(checks).map(([check, verdict]) => ({
      check: check as AttributionReport['comparisons'][number]['check'],
      baseline: null,
      after: null,
      attribution: verdict,
    })),
    newRegression: Object.values(checks).includes('new-failure'),
    preexistingOnly: false,
    unknownAttribution: false,
    acceptanceFailed: false,
  };
}

function outcome(overrides: Parameters<typeof emptyOutcome>[1] = {}) {
  return emptyOutcome('attributable', {
    taskType: 'bug-fix',
    scope: 'single-file',
    modelsUsed: ['acme/fast-1'],
    failureType: 'MODEL_WEAKNESS',
    ...overrides,
  });
}

describe('the model is scored on what it is answerable for', () => {
  it('excludes an inherited failure, so it cannot carry the observation', () => {
    // The worked example. Syntax is worth 0.10 and the model broke it; the
    // suite is worth 0.30 and was already red. Together they scored 0 on
    // evidence 0.40 and were admitted.
    const observed = outcome({ syntaxValid: false, testsPassed: false });
    const evidence = attributableEvidence(
      observed,
      attribution({ syntax: 'new-failure', tests: 'preexisting-failure' }),
    );

    expect(evidence.outcome.syntaxValid).toBe(false);
    expect(evidence.outcome.testsPassed).toBeNull();

    // 0.10 of 1.00, which the existing floor already refuses. No gate was
    // weakened to achieve this: the evidence simply stopped being overstated.
    expect(evidence.score.evidence).toBeCloseTo(0.1);
    expect(evidence.score.evidence).toBeLessThan(MINIMUM_EVIDENCE);
    expect(hasSubstantiveEvidence(evidence.outcome)).toBe(false);
    expect(observationFromOutcome(evidence.outcome, evidence.score)).toBeNull();
  });

  it('keeps a failure the attempt actually caused', () => {
    // The other direction. A real regression in the suite still trains.
    const observed = outcome({ testsPassed: false });
    const evidence = attributableEvidence(observed, attribution({ tests: 'new-failure' }));

    expect(evidence.outcome.testsPassed).toBe(false);
    expect(evidence.score.evidence).toBeCloseTo(0.3);
    expect(observationFromOutcome(evidence.outcome, evidence.score)).not.toBeNull();
  });

  it('counts a passing check whether or not it had a baseline', () => {
    // `unknown-baseline` covers checks that *passed* after the run. A pass needs
    // no prior state to be a pass, and excluding it would delete every positive
    // signal under `baseline: "skip"` -- switching learning off by accident.
    const observed = outcome({ testsPassed: true, failureType: null });
    const evidence = attributableEvidence(observed, attribution({ tests: 'unknown-baseline' }));

    expect(evidence.outcome.testsPassed).toBe(true);
    expect(evidence.score.score).toBe(1);
    expect(observationFromOutcome(evidence.outcome, evidence.score)).not.toBeNull();
  });

  it('excludes a failure whose prior state nobody established', () => {
    const observed = outcome({ testsPassed: false });
    const evidence = attributableEvidence(observed, attribution({ tests: 'unknown-baseline' }));

    expect(evidence.outcome.testsPassed).toBeNull();
    expect(observationFromOutcome(evidence.outcome, evidence.score)).toBeNull();
  });

  it('never filters acceptance, which is not compared at all', () => {
    // A criterion that fails after the attempt is the model not doing what was
    // asked, whether or not it also failed before. That is the one verdict a
    // baseline has no say over.
    const observed = outcome({ taskCriteriaMet: false, testsPassed: false });
    const evidence = attributableEvidence(
      observed,
      attribution({ tests: 'preexisting-failure', acceptance: 'not-comparable' }),
    );

    expect(evidence.outcome.taskCriteriaMet).toBe(false);
    expect(evidence.outcome.testsPassed).toBeNull();
    // 0.20 for the criterion alone: below the floor, so still refused -- but
    // refused for want of evidence, not because the criterion was discarded.
    expect(evidence.score.evidence).toBeCloseTo(0.2);
  });

  it('leaves the denominator alone, so excluding cannot inflate evidence', () => {
    // The trap. Dropping excluded dimensions from the weight table instead of
    // nulling them would turn 0.10 into 1.00 and wave the result straight past
    // the floor meant to catch it.
    const observed = outcome({ syntaxValid: false, testsPassed: false, buildPassed: false });
    const evidence = attributableEvidence(
      observed,
      attribution({
        syntax: 'new-failure',
        tests: 'preexisting-failure',
        build: 'preexisting-failure',
      }),
    );

    expect(evidence.score.evidence).toBeCloseTo(0.1);
    expect(evidence.score.score).toBe(0);
  });

  it('changes nothing when there is no attribution to apply', () => {
    const observed = outcome({ testsPassed: false });
    const evidence = attributableEvidence(observed, null);

    expect(evidence.outcome).toEqual(observed);
  });
});
