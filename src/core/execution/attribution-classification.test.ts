/**
 * What the classifier may conclude, given what was actually established.
 *
 * Three routes used to lead around attribution, and all three ended at the same
 * place — a verdict asserted on evidence nobody had:
 *
 * 1. `weakness.broke-validation` was guarded by `repositoryBrokenBeforeRun
 *    !== true`, which an *unstated* baseline satisfies. With nothing observed,
 *    every failing check after a run became the model's fault, under a reason
 *    string claiming validation "was passing before".
 * 2. The textual repository signatures ran before any baseline was consulted.
 *    "Cannot find module 'x'" reads identically whether the dependency was
 *    always missing or the model deleted it.
 * 3. A pre-existing failure outranked everything below it, so an unmet
 *    acceptance criterion — the one check that says whether the task was done —
 *    was reported as "your repository is broken, fix it first".
 */

import { describe, expect, it } from 'vitest';

import type { AttributionReport, ClassificationEvidence } from '../types/execution.js';
import { FailureClassifier } from './failure-classifier.js';
import { emptySignals } from './monitor.js';

const classifier = new FailureClassifier();

/** An attribution report asserting exactly what a test needs and nothing else. */
function attribution(overrides: Partial<AttributionReport> = {}): AttributionReport {
  return {
    baselineObserved: true,
    comparisons: [],
    newRegression: false,
    preexistingOnly: false,
    unknownAttribution: false,
    acceptanceFailed: false,
    ...overrides,
  };
}

/** A completed run that changed a file and left checks in the given state. */
function evidenceOf(
  failing: readonly ('tests' | 'acceptance' | 'syntax')[],
  extra: Partial<ClassificationEvidence> = {},
  output?: string,
): ClassificationEvidence {
  const checks = [...new Set<'tests' | 'acceptance' | 'syntax'>(['tests', ...failing])];

  return {
    signals: emptySignals(),
    changedFiles: ['src/session.ts'],
    validation: {
      plan: { checks, rationale: 'fixture' },
      results: checks.map((check) => ({
        check,
        passed: !failing.includes(check),
        summary: `${check} ${failing.includes(check) ? 'failed' : 'passed'}`,
        ...(output === undefined || !failing.includes(check) ? {} : { output }),
        durationMs: 1,
      })),
      passed: failing.length === 0,
      evaluated: true,
      skipped: [],
    },
    ...extra,
  };
}

describe('an unobserved baseline is not a healthy one', () => {
  it('does not blame the model when nothing established the prior state', () => {
    // The guard was `!== true`, which absence satisfies. Nothing here says the
    // check was passing before, so nothing may say the model broke it.
    const verdict = classifier.classify(evidenceOf(['tests']));

    expect(verdict.failureType).not.toBe('MODEL_WEAKNESS');
    expect(verdict.modelAttributable).toBe(false);
    expect(verdict.signals).not.toContain('weakness.broke-validation');
  });

  it('still blames it when the comparison proves a regression', () => {
    // The other direction, which matters just as much: an over-correction that
    // excused everything would be the same defect wearing the opposite sign.
    const verdict = classifier.classify(
      evidenceOf(['tests'], { attribution: attribution({ newRegression: true }) }),
    );

    expect(verdict.failureType).toBe('MODEL_WEAKNESS');
    expect(verdict.signals).toContain('weakness.broke-validation');
  });

  it('treats a comparison that established nothing as unknown', () => {
    // A report exists but found no baseline. That is the `baseline: "skip"`
    // case, and it must behave like no report at all rather than like a clean
    // one.
    const verdict = classifier.classify(
      evidenceOf(['tests'], {
        attribution: attribution({ baselineObserved: false, unknownAttribution: true }),
      }),
    );

    expect(verdict.failureType).not.toBe('MODEL_WEAKNESS');
  });
});

describe('a repository signature in the text does not outrank a proven regression', () => {
  const MISSING_MODULE = "Error: Cannot find module 'left-pad'";

  it('is a repository problem when nothing says the attempt caused it', () => {
    const verdict = classifier.classify(evidenceOf(['tests'], {}, MISSING_MODULE));

    expect(verdict.failureType).toBe('REPOSITORY_PROBLEM');
    expect(verdict.signals).toContain('text.repository');
  });

  it('is the model’s doing when the check was passing before', () => {
    // The model removed the dependency. The text is identical; only the
    // comparison can tell the two apart, and it now gets to.
    const verdict = classifier.classify(
      evidenceOf(['tests'], { attribution: attribution({ newRegression: true }) }, MISSING_MODULE),
    );

    expect(verdict.failureType).toBe('MODEL_WEAKNESS');
    expect(verdict.signals).not.toContain('text.repository');
  });
});

describe('an inherited failure does not mask evidence pointing at the model', () => {
  const inherited = { attribution: attribution({ preexistingOnly: true }) };

  it('reports a repository problem when that is all there is', () => {
    expect(classifier.classify(evidenceOf(['tests'], inherited)).failureType).toBe(
      'REPOSITORY_PROBLEM',
    );
  });

  it('reports the unmet acceptance criterion instead', () => {
    // The task was not done. Saying "your repository is broken, fix it first"
    // is both wrong and unhelpful when the criterion is the thing that judges
    // whether RoutePilot did what it was asked.
    const verdict = classifier.classify(
      evidenceOf(['tests', 'acceptance'], {
        attribution: attribution({ preexistingOnly: true, acceptanceFailed: true }),
      }),
    );

    expect(verdict.failureType).toBe('MODEL_WEAKNESS');
    expect(verdict.signals).toContain('weakness.acceptance-failed');
  });

  it('reports a model that was visibly flailing instead', () => {
    const verdict = classifier.classify(
      evidenceOf(['tests'], {
        ...inherited,
        signals: { ...emptySignals(), maxConsecutiveToolFailures: 5 },
      }),
    );

    expect(verdict.failureType).toBe('MODEL_WEAKNESS');
    expect(verdict.signals).toContain('weakness.consecutive-tool-failures');
  });
});

describe('a caller who states the prior state outranks the comparison', () => {
  it('believes an explicit "already broken" over a report claiming a regression', () => {
    // The override exists for callers that know without having observed. An
    // always-supplied comparison must not be able to shadow one.
    const verdict = classifier.classify(
      evidenceOf(['tests'], {
        attribution: attribution({ newRegression: true }),
        repositoryBrokenBeforeRun: true,
      }),
    );

    expect(verdict.failureType).toBe('REPOSITORY_PROBLEM');
  });

  it('believes an explicit "was healthy" over a report that established nothing', () => {
    const verdict = classifier.classify(
      evidenceOf(['tests'], {
        attribution: attribution({ baselineObserved: false }),
        repositoryBrokenBeforeRun: false,
      }),
    );

    expect(verdict.failureType).toBe('MODEL_WEAKNESS');
  });
});

describe('the world outranks all of it', () => {
  it.each([
    ['a cancellation', { signals: { ...emptySignals(), cancelled: true } }, 'USER_CANCELLED'],
    [
      'an environment failure the adapter reported',
      { adapterFailureType: 'ENVIRONMENT_FAILURE' as const },
      'ENVIRONMENT_FAILURE',
    ],
    [
      'a provider failure the adapter reported',
      { adapterFailureType: 'PROVIDER_FAILURE' as const },
      'PROVIDER_FAILURE',
    ],
  ])('%s still wins over acceptance and a new regression', (_label, extra, expected) => {
    // Attribution says the model broke something *and* missed its criterion.
    // None of that matters if the run was cancelled or never reached a working
    // provider: an interruption is not a verdict on the model.
    const verdict = classifier.classify(
      evidenceOf(['tests', 'acceptance'], {
        attribution: attribution({ newRegression: true, acceptanceFailed: true }),
        ...extra,
      }),
    );

    expect(verdict.failureType).toBe(expected);
    expect(verdict.modelAttributable).toBe(false);
  });
});
