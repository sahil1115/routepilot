/**
 * Six answers, not a boolean.
 *
 * The question after a run is not "is this check green" but "did this attempt
 * make things worse", and those only coincide in a repository that started
 * green. Every case below is one way they come apart.
 */

import { describe, expect, it } from 'vitest';

import type { ValidationCheck, ValidationReport } from '../types/execution.js';
import { compareValidation } from './attribution.js';

/** A report in which each named check produced the given verdict. */
function report(verdicts: Partial<Record<ValidationCheck, boolean | null>>): ValidationReport {
  const checks = Object.keys(verdicts) as ValidationCheck[];
  const results = checks.map((check) => ({
    check,
    passed: verdicts[check] ?? null,
    summary: `${check}: ${String(verdicts[check])}`,
    durationMs: 1,
  }));

  return {
    plan: { checks, rationale: 'fixture' },
    results,
    passed: results.every((result) => result.passed !== false),
    evaluated: results.some((result) => result.passed !== null),
    skipped: results.filter((result) => result.passed === null).map((result) => result.check),
  };
}

/** The attribution reached for one check. */
function attributionOf(
  before: Partial<Record<ValidationCheck, boolean | null>> | undefined,
  after: Partial<Record<ValidationCheck, boolean | null>> | undefined,
  check: ValidationCheck = 'tests',
) {
  const compared = compareValidation(
    before === undefined ? undefined : report(before),
    after === undefined ? undefined : report(after),
  );
  return compared.comparisons.find((entry) => entry.check === check)?.attribution;
}

describe('one check, before and after', () => {
  it('calls a check that was passing and now fails a new failure', () => {
    // Test A. The attempt did this, and it is legitimate negative evidence.
    expect(attributionOf({ tests: true }, { tests: false })).toBe('new-failure');
  });

  it('calls a check that was already failing pre-existing', () => {
    // Test B. The attempt did not do this, whatever else it did.
    expect(attributionOf({ tests: false }, { tests: false })).toBe('preexisting-failure');
  });

  it('calls a check it repaired resolved, not a regression', () => {
    // Test C. The model improved the repository; nothing here is a failure.
    expect(attributionOf({ tests: false }, { tests: true })).toBe('failure-resolved');
  });

  it('calls a failure with no established baseline unknown', () => {
    // Test D. The honest answer, and the one the old `?? false` refused to give.
    expect(attributionOf({ tests: null }, { tests: false })).toBe('unknown-baseline');
    expect(attributionOf(undefined, { tests: false })).toBe('unknown-baseline');
  });

  it('calls an unchanged green check unchanged', () => {
    expect(attributionOf({ tests: true }, { tests: true })).toBe('unchanged-pass');
  });

  it('attributes nothing to a check that produced no verdict now', () => {
    expect(attributionOf({ tests: true }, { tests: null })).toBe('not-comparable');
  });
});

describe('acceptance criteria are never compared', () => {
  it('is not a regression for failing before and passing after', () => {
    // Test E. The bug-fix shape: the criterion proves the bug, so it is meant
    // to fail beforehand and `FAIL -> PASS` is the evidence of success.
    const compared = compareValidation(report({ acceptance: false }), report({ acceptance: true }));

    expect(attributionOf({ acceptance: false }, { acceptance: true }, 'acceptance')).toBe(
      'not-comparable',
    );
    expect(compared.newRegression).toBe(false);
    expect(compared.acceptanceFailed).toBe(false);
  });

  it('is reported as unmet, not as newly introduced, when it still fails', () => {
    // Test F. The model did not do what was asked. That is a task failure and
    // it is attributable — but it is not a regression, and describing it as one
    // would blame the attempt for the bug it was sent to fix.
    const compared = compareValidation(
      report({ acceptance: false }),
      report({ acceptance: false }),
    );

    expect(compared.acceptanceFailed).toBe(true);
    expect(compared.newRegression).toBe(false);
    expect(compared.preexistingOnly).toBe(false);
  });

  it('does not let a passing suite hide it', () => {
    const compared = compareValidation(
      report({ tests: true }),
      report({ tests: true, acceptance: false }),
    );

    expect(compared.acceptanceFailed).toBe(true);
    expect(compared.newRegression).toBe(false);
  });
});

describe('the report as a whole', () => {
  it('does not claim a pre-existing failure when nothing failed', () => {
    // "Nothing is wrong" and "what is wrong was already wrong" are different
    // claims, and only the second is an attribution.
    const compared = compareValidation(report({ tests: true }), report({ tests: true }));

    expect(compared.preexistingOnly).toBe(false);
    expect(compared.newRegression).toBe(false);
    expect(compared.baselineObserved).toBe(true);
  });

  it('reports a new regression even when something was already red', () => {
    // The case a whole-repository summary gets wrong by construction: the
    // suite was failing beforehand, and the attempt broke the build on top of
    // it. Collapsing that to "the repository was broken" excuses the damage.
    const compared = compareValidation(
      report({ tests: false, build: true }),
      report({ tests: false, build: false }),
    );

    expect(compared.newRegression).toBe(true);
    expect(compared.preexistingOnly).toBe(false);
  });

  it('knows nothing was established when no baseline ran', () => {
    const compared = compareValidation(undefined, report({ tests: false }));

    expect(compared.baselineObserved).toBe(false);
    expect(compared.unknownAttribution).toBe(true);
    expect(compared.newRegression).toBe(false);
  });

  it('treats a baseline whose checks all failed to run as no baseline', () => {
    const compared = compareValidation(report({ tests: null }), report({ tests: false }));

    expect(compared.baselineObserved).toBe(false);
    expect(compared.unknownAttribution).toBe(true);
  });

  it('compares every check either plan named, once each', () => {
    const compared = compareValidation(
      report({ syntax: true, tests: true }),
      report({ tests: false, build: false }),
    );

    expect(compared.comparisons.map((entry) => entry.check)).toEqual(['syntax', 'tests', 'build']);
  });
});
