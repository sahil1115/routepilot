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

  it('does not mask a failed acceptance criterion', () => {
    // A criterion is the user's own statement of what "done" means. A pattern
    // matched in some other check's output is weaker evidence than that, and
    // telling them to repair their repository when the check they wrote to
    // judge the task is the thing that failed is the same masking rule 7b
    // avoids -- reached by a different route.
    const verdict = classifier.classify(
      evidenceOf(
        ['tests', 'acceptance'],
        { attribution: attribution({ preexistingOnly: true, acceptanceFailed: true }) },
        MISSING_MODULE,
      ),
    );

    expect(verdict.failureType).toBe('MODEL_WEAKNESS');
    expect(verdict.signals).toContain('weakness.acceptance-failed');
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

describe('a model the provider will not serve is not a mystery', () => {
  const REFUSED =
    "There's an issue with the selected model (haiku-4-5). It may not exist or you " +
    'may not have access to it. Run --model to pick a different model.';

  it('passes on the adapter’s own account instead of calling it unexplained', () => {
    // Observed in a real verification run. The adapter said precisely what was
    // wrong and RoutePilot reported "the failure could not be explained", then
    // retried the identical impossible request before giving up.
    const verdict = classifier.classify({
      signals: emptySignals(),
      adapterErrorSummary: REFUSED,
    });

    expect(verdict.failureType).toBe('PROVIDER_FAILURE');
    expect(verdict.signals).toContain('text.model-unavailable');
    // And it is not the model's fault in the sense learning cares about.
    expect(verdict.modelAttributable).toBe(false);
  });

  it.each([
    'Unknown model: gpt-9',
    'The model claude-x does not exist',
    'invalid model specified',
    'you do not have access to this model',
  ])('recognises "%s"', (summary) => {
    expect(
      classifier.classify({ signals: emptySignals(), adapterErrorSummary: summary }).failureType,
    ).toBe('PROVIDER_FAILURE');
  });

  it('does not let a test suite imitate the claim', () => {
    // The same rule the budget pattern now follows. A suite that prints
    // "unknown model" while failing knows nothing about model availability.
    const verdict = classifier.classify(
      evidenceOf(
        ['tests'],
        { attribution: attribution({ newRegression: true }) },
        'Unknown model: fixture',
      ),
    );

    expect(verdict.failureType).toBe('MODEL_WEAKNESS');
  });
});
