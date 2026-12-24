/**
 * A failed check has to be useful to whoever works on the task next.
 *
 * It used to be reduced to its name. The next attempt read "Failing checks:
 * tests", a retry of the same model read nothing at all, and a suite whose
 * failure mentioned an HTTP status was taken for a provider outage.
 */

import { describe, expect, it, vi } from 'vitest';

import type { CommandOutcome } from '../ports.js';
import { LearnedSuccessModel } from '../learning/success-model.js';
import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import { ValidationEngine } from '../execution/validation.js';
import { keepEnds, reportFailures } from '../escalation/failure-report.js';
import type { EscalationLimits } from '../types/escalation.js';
import type { ModelSpec } from '../types/model.js';
import type { ValidationReport } from '../types/execution.js';
import { ScriptedExecutor, steppingClock, succeeds } from '../../test-support/e2e-fixtures.js';
import {
  cheapModel,
  featuresFor,
  mediumModel,
  policy,
} from '../../test-support/routing-fixtures.js';
import { TaskRunner } from './task-runner.js';

const TASK = 'Fix the failing test in src/api.ts.';
const FAILURE = 'src/api.test.ts:12 AssertionError: expected 200, got 500';

const passes: CommandOutcome = {
  started: true,
  exitCode: 0,
  stdout: 'ok',
  stderr: '',
  timedOut: false,
};
const fails = (stdout = FAILURE): CommandOutcome => ({ ...passes, exitCode: 1, stdout });

/** `suite` is what the tests say: before anything runs, then after each attempt. */
function setup(models: ModelSpec[], suite: CommandOutcome[], limits?: EscalationLimits) {
  const registry = new ModelRegistry(models);
  const learned = new LearnedSuccessModel();
  const observe = vi.spyOn(learned, 'observe');
  const executor = new ScriptedExecutor({}, succeeds(['src/api.ts']));
  let checked = 0;
  const runner = new TaskRunner({
    models: registry,
    router: new RoutingEngine(registry),
    executor,
    learned,
    clock: steppingClock(),
    ...(limits === undefined ? {} : { limits }),
    validation: new ValidationEngine({
      runner: { run: () => Promise.resolve(suite[checked++] ?? passes) },
      commands: { tests: { command: 'npm', args: ['run', 'test'], display: 'npm run test' } },
    }),
  });
  return {
    executor,
    observe,
    briefing: (index: number) => executor.calls[index]?.request.priorAttemptSummary,
    run: () =>
      runner.run({
        requestId: 'feedback',
        task: TASK,
        workspaceRoot: '/workspace',
        features: featuresFor(TASK),
        policy: policy({ minimumSuccessProbability: 0.5 }),
      }),
  };
}

describe('the next attempt is told what failed', () => {
  it('gives a stronger model the command and what it printed', async () => {
    const built = setup([cheapModel(), mediumModel()], [passes, fails(), passes]);
    const result = await built.run();

    expect(built.executor.executedModelIds).toEqual([cheapModel().id, mediumModel().id]);
    expect(built.briefing(0)).toBeUndefined();
    expect(built.briefing(1)).toContain('tests: npm run test (exit code 1)');
    expect(built.briefing(1)).toContain(FAILURE);
    expect(result.outcome).toBe('succeeded');
  });

  it('does not record the output with the run', async () => {
    const built = setup([cheapModel(), mediumModel()], [passes, fails(), passes]);
    expect(JSON.stringify(await built.run())).not.toContain('AssertionError');
  });

  it('says so when a check was failing before the task began', () => {
    const report: ValidationReport = {
      plan: { checks: ['tests'], rationale: 'x' },
      results: [{ check: 'tests', passed: false, summary: 'x', output: FAILURE, durationMs: 1 }],
      passed: false,
      evaluated: true,
      skipped: [],
    };
    const inherited = {
      baselineObserved: true,
      comparisons: [
        { check: 'tests', baseline: false, after: false, attribution: 'preexisting-failure' },
      ],
      newRegression: false,
      preexistingOnly: true,
      unknownAttribution: false,
      acceptanceFailed: false,
    } as const;
    expect(reportFailures(report, inherited)).toContain('already failing before the task');
    expect(reportFailures(report, null)).not.toContain('already failing');
    expect(reportFailures(undefined, null)).toBeNull();
  });

  it('stays small enough for a command line, however much was printed', async () => {
    const noise = `first error\n${'x'.repeat(100_000)}\n${FAILURE}`;
    const built = setup([cheapModel(), mediumModel()], [passes, fails(noise), passes]);
    await built.run();

    expect(built.briefing(1)?.length).toBeLessThan(8_000);
    expect(built.briefing(1)).toContain('first error');
    expect(built.briefing(1)).toContain(FAILURE);
  });
});

describe('a model with nothing above it', () => {
  it('gets one chance to repair what it broke', async () => {
    const built = setup([cheapModel()], [passes, fails(), passes]);
    const result = await built.run();

    expect(result.outcome).toBe('succeeded');
    expect(result.escalations[0]?.action).toBe('retry');
    expect(built.briefing(1)).toContain(FAILURE);
  });

  it('is not credited with getting it right first time', async () => {
    const built = setup([cheapModel()], [passes, fails(), passes]);
    const result = await built.run();

    expect(result.learning?.eligibility).toBe('repaired');
    expect(built.observe).not.toHaveBeenCalled();
  });

  it('stops after that, and is still answerable for the damage', async () => {
    const built = setup([cheapModel()], [passes, fails(), fails()]);
    const result = await built.run();

    expect(result.attempts.map((attempt) => attempt.failureType)).toEqual([
      'MODEL_WEAKNESS',
      'MODEL_WEAKNESS',
    ]);
    expect(result.outcome).toBe('stopped');
    expect(built.observe).toHaveBeenCalledTimes(1);
  });

  it('gets none when retries are switched off', async () => {
    const built = setup([cheapModel()], [passes, fails()], {
      maxEscalationsPerTask: 2,
      maxRetriesPerModel: 0,
    });
    expect((await built.run()).attempts).toHaveLength(1);
  });
});

describe('damage done during the run is never called the repository’s', () => {
  it('when a stronger model does not repair it', async () => {
    const built = setup([cheapModel(), mediumModel()], [passes, fails(), fails(), fails()]);
    const result = await built.run();

    expect(result.attempts.map((attempt) => attempt.failureType)).not.toContain(
      'REPOSITORY_PROBLEM',
    );
    expect(result.outcome).toBe('stopped');
  });
});

describe('keepEnds', () => {
  it('leaves short text alone and drops the middle of long text', () => {
    expect(keepEnds('short', 10)).toBe('short');
    const kept = keepEnds(`START${'x'.repeat(500)}END`, 100);
    expect(kept).toMatch(/^START/);
    expect(kept).toMatch(/END$/);
    expect(kept).toContain('408 characters left out');
  });
});
