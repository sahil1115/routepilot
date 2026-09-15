/**
 * The baseline is observed, not assumed.
 *
 * ## The defect, for the record
 *
 * `TaskRunnerOptions.repositoryBrokenBeforeRun` had exactly one assignment in
 * the tree — `options.repositoryBrokenBeforeRun ?? false` — and `src/cli/run.ts`
 * never passed it. So every production run asserted "the repository was proven
 * healthy" on the strength of a `??`, and the two classifier rules that read it
 * broke in opposite directions: `signal.pre-existing-failure` (`=== true`)
 * could never fire, and `weakness.broke-validation` (`!== true`) always could.
 *
 * The damage was not confined to a label. `MODEL_WEAKNESS` is the only
 * model-attributable failure type, so a repository that arrived with a failing
 * test suite had that failure blamed on the model, bought an escalation to a
 * more expensive one, and trained P(success) downwards — all from a literal.
 *
 * ## What is asserted here
 *
 * That the pre-execution state is now *measured*: before the agent runs, using
 * the same validation engine the run is judged by, excluding acceptance
 * criteria, and that the result reaches the classifier.
 *
 * Both directions matter. A pre-existing failure must stop being blamed on the
 * model, **and** a failure the model really did introduce must still be caught
 * — an over-correction that excused everything would be the same bug wearing
 * the opposite sign.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { LearnedSuccessModel } from '../learning/success-model.js';
import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import { ValidationEngine } from '../execution/validation.js';
import type { CheckCommand } from '../execution/validation.js';
import type { BaselineMode } from '../types/execution.js';
import {
  ScriptedCommandRunner,
  ScriptedExecutor,
  steppingClock,
  succeeds,
} from '../../test-support/e2e-fixtures.js';
import {
  cheapModel,
  featuresFor,
  mediumModel,
  policy,
} from '../../test-support/routing-fixtures.js';
import { TaskRunner } from './task-runner.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const TASK = 'Rename this variable.';
const TESTS: CheckCommand = { command: 'npm', args: ['run', 'test'] };

interface Options {
  /** Checks failing before the agent runs. */
  readonly failingBefore?: readonly string[];
  /** Checks failing once it has. Left alone when absent. */
  readonly failingAfter?: readonly string[];
  readonly models?: ModelRegistry;
  readonly baseline?: BaselineMode;
  readonly acceptance?: readonly CheckCommand[];
  /** Overrides the task, for plans wider than syntax and tests. */
  readonly task?: string;
  /** Extra commands, for a plan that includes a build. */
  readonly build?: CheckCommand;
  /**
   * Policy relaxations. The wide task below is repository-wide and touches
   * credentials, so at the configured defaults no model is viable and the run
   * never reaches the classifier at all.
   */
  readonly policyOverrides?: Parameters<typeof policy>[0];
}

function build(options: Options = {}) {
  const models = options.models ?? new ModelRegistry([cheapModel()]);
  const commands = new ScriptedCommandRunner(options.failingBefore ?? []);
  const learned = new LearnedSuccessModel();
  const observe = vi.spyOn(learned, 'observe');

  /** Command requests seen at the moment the agent finished. */
  let requestsBeforeExecution = -1;

  const executor = new ScriptedExecutor(
    {},
    {
      ...succeeds(['src/touched.ts']),
      afterExecute: () => {
        // Only the first execution. A run that retries would otherwise
        // overwrite this with a count that includes the earlier attempt's own
        // validation, which is not "what ran before the agent did".
        if (requestsBeforeExecution < 0) requestsBeforeExecution = commands.requests.length;
        if (options.failingAfter !== undefined) commands.setFailing(options.failingAfter);
      },
    },
  );

  const runner = new TaskRunner({
    models,
    router: new RoutingEngine(models),
    executor,
    learned,
    clock: steppingClock(),
    ...(options.baseline === undefined ? {} : { baseline: options.baseline }),
    validation: new ValidationEngine({
      runner: commands,
      commands: { tests: TESTS, ...(options.build === undefined ? {} : { build: options.build }) },
      ...(options.acceptance === undefined ? {} : { acceptance: options.acceptance }),
    }),
  });

  const task = options.task ?? TASK;

  return {
    commands,
    observe,
    baselineRequests: () => requestsBeforeExecution,
    run: () =>
      runner.run({
        requestId: 'baseline',
        task,
        workspaceRoot: '/workspace',
        features: featuresFor(task),
        policy: policy(options.policyOverrides ?? {}),
      }),
  };
}

describe('the pre-execution state is measured', () => {
  it('runs checks before the agent does, not only after', async () => {
    const built = build();
    await built.run();

    // Sampled at the moment the agent finished: commands had already run.
    expect(built.baselineRequests()).toBeGreaterThan(0);
  });

  it('is supplied by the production CLI', async () => {
    // Asserted against the source, because the defect was a missing *argument*
    // at one construction site and every unit test passed throughout. The same
    // shape of guard as `prediction-recording.test.ts`, which exists for the
    // same reason.
    const source = await readFile(join(root, 'src', 'cli', 'run.ts'), 'utf8');

    expect(source).toContain('new TaskRunner({');
    expect(source).toMatch(/baseline:\s*config\.routing\.baseline/);
  });

  it('no longer reads an unobserved baseline as a healthy one', async () => {
    const source = await readFile(join(root, 'src', 'core', 'run', 'task-runner.ts'), 'utf8');

    expect(source).not.toContain('options.repositoryBrokenBeforeRun ?? false');
  });

  it('observes nothing when asked to skip', async () => {
    const built = build({ baseline: 'skip' });
    await built.run();

    expect(built.baselineRequests()).toBe(0);
  });
});

describe('a failure that was already there is not the model’s', () => {
  it('classifies an unchanged failing suite as a repository problem', async () => {
    // Red before, red after, and the model touched an unrelated file.
    const built = build({ failingBefore: ['npm run test'] });
    const result = await built.run();

    expect(result.attempts[0]?.failureType).toBe('REPOSITORY_PROBLEM');
    expect(result.signals?.testsPassed).toBe(false);
  });

  it('records no observation for it', async () => {
    // `REPOSITORY_PROBLEM` is not model-attributable, so the score says so and
    // `observationFromOutcome` refuses on its first rule. Nothing is taught.
    const built = build({ failingBefore: ['npm run test'] });
    await built.run();

    expect(built.observe).not.toHaveBeenCalled();
  });

  it('does not buy a more capable model to fix it', async () => {
    // The expensive half of the defect. A stronger model cannot repair a
    // repository that was broken before the task began, so escalation asks the
    // user rather than spending.
    const built = build({
      failingBefore: ['npm run test'],
      models: new ModelRegistry([cheapModel(), mediumModel()]),
    });
    const result = await built.run();

    expect(result.escalations[0]?.action).toBe('ask-user');
    expect(result.escalations[0]?.modelAttributable).toBe(false);
    expect(result.outcome).toBe('needs-clarification');
  });
});

describe('a failure the model introduced still is', () => {
  it('classifies a suite it broke as model weakness', async () => {
    // The over-correction this must not become. Green beforehand, red
    // afterwards, files changed: that is the model's doing and still counts.
    const built = build({ failingBefore: [], failingAfter: ['npm run test'] });
    const result = await built.run();

    expect(result.attempts[0]?.failureType).toBe('MODEL_WEAKNESS');
    expect(result.attempts[0]?.failureReason).toMatch(/fail validation that was passing before/i);
  });

  it('still escalates, and still teaches', async () => {
    const built = build({ failingBefore: [], failingAfter: ['npm run test'] });
    const result = await built.run();

    expect(result.escalations[0]?.modelAttributable).toBe(true);

    // One model, so nothing is refused for being a multi-model outcome.
    expect(built.observe).toHaveBeenCalledTimes(1);
    expect(built.observe.mock.calls[0]?.[0]).toMatchObject({
      modelId: cheapModel().id,
      success: 0,
    });
  });
});

describe('acceptance criteria are excluded from the baseline', () => {
  it('runs them after the agent, never before it', async () => {
    // A criterion describes the task being asked for, so it is *expected* to
    // fail beforehand — "fix the login bug" ships a check that proves the bug.
    // Baselining it would turn the evidence of success into a regression.
    const built = build({ acceptance: [{ command: 'npm', args: ['run', 'e2e'] }] });
    await built.run();

    const acceptanceAt = built.commands.requests.findIndex((request) =>
      [request.command, ...request.args].join(' ').includes('npm run e2e'),
    );

    expect(acceptanceAt).toBeGreaterThanOrEqual(0);
    // It ran, and it ran after the baseline pass had finished.
    expect(acceptanceAt).toBeGreaterThanOrEqual(built.baselineRequests());
  });
});

describe('a red repository does not excuse new damage', () => {
  /**
   * A repository-wide task, so the plan covers syntax, build and tests.
   *
   * The policy is relaxed to the point of permissiveness for these two, because
   * the subject is attribution and not routing: at the configured thresholds no
   * model is viable for a task this wide and the run never reaches a classifier
   * at all.
   */
  const WIDE = 'Refactor authentication across the repository.';

  it('attributes the build it broke to the attempt, red suite or not', async () => {
    // The case a whole-repository summary gets wrong by construction. The
    // suite was already failing; the attempt broke the build on top of it.
    // Collapsing that to "the repository was broken" would excuse the damage,
    // which is the original defect wearing the opposite sign.
    const built = build({
      task: WIDE,
      build: { command: 'npm', args: ['run', 'build'] },
      failingBefore: ['npm run test'],
      failingAfter: ['npm run test', 'npm run build'],
      policyOverrides: { minimumSuccessProbability: 0.05, maxRisk: 1 },
    });
    const result = await built.run();

    expect(result.attempts[0]?.failureType).toBe('MODEL_WEAKNESS');
    expect(result.attempts[0]?.failedChecks).toContain('build');
    expect(result.attempts[0]?.failedChecks).toContain('tests');
  });

  it('still excuses the suite when only the pre-existing failure remains', async () => {
    // Same wide plan, same red suite, nothing new broken: back to a repository
    // problem. The distinction is the comparison, not the breadth of the plan.
    const built = build({
      task: WIDE,
      build: { command: 'npm', args: ['run', 'build'] },
      failingBefore: ['npm run test'],
      policyOverrides: { minimumSuccessProbability: 0.05, maxRisk: 1 },
    });
    const result = await built.run();

    expect(result.attempts[0]?.failureType).toBe('REPOSITORY_PROBLEM');
  });
});

describe('with no baseline, nothing is attributed to anyone', () => {
  it('does not blame or train when observation is switched off', async () => {
    // The end of the chain, through the real runner. `baseline: "skip"` leaves
    // every comparison unknown, and unknown must not read as healthy: the
    // failing suite is not evidence about this model, so nothing is learned
    // from it and no more capable model is bought to fix it.
    const built = build({ baseline: 'skip', failingBefore: ['npm run test'] });
    const result = await built.run();

    expect(built.baselineRequests()).toBe(0);
    expect(result.signals?.testsPassed).toBe(false);
    expect(result.attempts[0]?.failureType).not.toBe('MODEL_WEAKNESS');
    expect(built.observe).not.toHaveBeenCalled();
  });
});
