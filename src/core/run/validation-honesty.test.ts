/**
 * A run is not a success because nothing contradicted it.
 *
 * Two defects, found by review and reproduced here before they were fixed.
 *
 * 1. `ValidationReport.passed` answers "did anything fail". A plan whose checks
 *    were all skipped answers that with "no", so an unvalidated run read as a
 *    passing one — and production configured no commands at all, which made
 *    that *every* run. A user was told `succeeded` on the agent's own word.
 *
 * 2. Validation ran only when the agent reported `completed`, so a failed
 *    attempt reached the classifier with no validation evidence whatever. The
 *    `weakness.broke-validation` rule was therefore unreachable on the one path
 *    it exists for, and a model that left the workspace broken looked exactly
 *    like a provider outage.
 */

import { describe, expect, it, vi } from 'vitest';
import { LearnedSuccessModel } from '../learning/success-model.js';

import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import { ValidationEngine } from '../execution/validation.js';
import {
  makesBadEdits,
  ScriptedCommandRunner,
  ScriptedExecutor,
  steppingClock,
  succeeds,
  type ScriptedRun,
} from '../../test-support/e2e-fixtures.js';
import {
  cheapModel,
  featuresFor,
  mediumModel,
  policy,
} from '../../test-support/routing-fixtures.js';
import { TaskRunner } from './task-runner.js';

const TASK = 'Rename this variable.';
const LADDER = [cheapModel(), mediumModel()];

/** Commands the engine will be given, if any. */
type Commands = ConstructorParameters<typeof ValidationEngine>[0]['commands'];

function runnerWith(options: {
  commands?: Commands;
  failing?: readonly string[];
  scripts?: Record<string, ScriptedRun>;
  withEngine?: boolean;
  acceptance?: ConstructorParameters<typeof ValidationEngine>[0]['acceptance'];
  commandRunner?: ConstructorParameters<typeof ValidationEngine>[0]['runner'];
}) {
  const models = new ModelRegistry(LADDER);
  const executor = new ScriptedExecutor(options.scripts ?? {});
  const learned = new LearnedSuccessModel();
  const observe = vi.spyOn(learned, 'observe');

  return {
    executor,
    observe,
    runner: new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor,
      learned,
      clock: steppingClock(),
      ...(options.withEngine === false
        ? {}
        : {
            validation: new ValidationEngine({
              runner: options.commandRunner ?? new ScriptedCommandRunner(options.failing ?? []),
              acceptance: options.acceptance,
              ...(options.commands === undefined ? {} : { commands: options.commands }),
            }),
          }),
    }),
  };
}

async function run(built: ReturnType<typeof runnerWith>) {
  return built.runner.run({
    requestId: 'validation-honesty',
    task: TASK,
    workspaceRoot: '/workspace',
    features: featuresFor(TASK),
    policy: policy(),
  });
}

describe('a run nobody validated is not a success', () => {
  it('reports `unverified` when checks were planned and none produced a verdict', async () => {
    // The production case exactly: an engine is wired, the task warrants
    // checks, and no command is configured for any of them.
    const result = await run(runnerWith({}));

    expect(result.outcome).toBe('unverified');
    expect(result.reason).toMatch(/nothing verified it/i);
  });

  it('does not record a task criterion nobody checked', async () => {
    // The claim must not reach scoring, learning or calibration either. This is
    // the same "absent is not zero" rule the rest of the outcome already keeps.
    const result = await run(runnerWith({}));

    expect(result.signals?.taskCriteriaMet).toBeNull();
    expect(result.score?.score ?? null).toBeNull();
  });

  it('does not escalate merely because nothing could be checked', async () => {
    // The tempting over-correction. An unverified run is not a failed one:
    // escalating here would buy a more expensive model on the absence of
    // evidence rather than on evidence of a problem.
    const built = runnerWith({});
    const result = await run(built);

    expect(result.escalations).toEqual([]);
    expect(built.executor.executedModelIds).toHaveLength(1);
  });

  it('reports `succeeded` once a check actually passes', async () => {
    const result = await run(
      runnerWith({ commands: { tests: { command: 'npm', args: ['run', 'test'] } } }),
    );

    expect(result.outcome).toBe('succeeded');
    // The passing suite is what earns it, and it is recorded as itself.
    // `taskCriteriaMet` stays null even here: a green suite is evidence about
    // the suite, and reading it as "the task did what was asked" is the
    // circularity that let a lone typecheck train the router. See
    // `evidence-admission.test.ts`.
    expect(result.signals?.testsPassed).toBe(true);
    expect(result.signals?.taskCriteriaMet).toBeNull();
  });

  it.each([false, true])('does not learn from missing checks (engine: %s)', async (withEngine) => {
    const built = runnerWith({ withEngine });
    const result = await run(built);
    expect(result.outcome).toBe('unverified');
    expect(result.attempts[0]?.succeeded).toBe(false);
    expect(result.attempts[0]?.failureType).toBeNull();
    expect(result.escalations).toEqual([]);
    expect(built.observe).not.toHaveBeenCalled();
  });

  it('reports unverified for an empty validation plan', async () => {
    const built = runnerWith({
      scripts: Object.fromEntries(LADDER.map((model) => [model.id, succeeds([])])),
    });
    const result = await built.runner.run({
      requestId: 'empty-plan',
      task: 'Explain this code.',
      workspaceRoot: '/workspace',
      features: {
        ...featuresFor(TASK),
        task: { ...featuresFor(TASK).task, taskType: 'explanation' },
      },
      policy: policy(),
    });
    expect(result.outcome).toBe('unverified');
    expect(built.observe).not.toHaveBeenCalled();
  });

  it('marks a report evaluated only when a check produced a verdict', async () => {
    const engine = new ValidationEngine({ runner: new ScriptedCommandRunner([]) });
    const skipped = await engine.run({ checks: ['tests'], rationale: 'x' }, '/workspace');

    // Both are true, and only together do they mean anything.
    expect(skipped.passed).toBe(true);
    expect(skipped.evaluated).toBe(false);
  });
});

describe('explicit acceptance criteria', () => {
  it('does not learn when acceptance cannot run despite a passing suite', async () => {
    const built = runnerWith({
      commands: { tests: { command: 'tests', args: [] } },
      acceptance: [{ command: 'missing', args: [] }],
      commandRunner: {
        run: (request) =>
          Promise.resolve({
            started: request.command !== 'missing',
            exitCode: request.command === 'missing' ? null : 0,
            stdout: '',
            stderr: '',
            timedOut: false,
          }),
      },
    });
    const result = await run(built);
    expect(result.outcome).toBe('unverified');
    expect(result.signals?.testsPassed).toBe(true);
    expect(result.signals?.taskCriteriaMet).toBeNull();
    expect(result.escalations).toEqual([]);
    expect(built.observe).not.toHaveBeenCalled();
  });

  it('escalates when acceptance fails despite a passing suite', async () => {
    const built = runnerWith({
      commands: { tests: { command: 'npm', args: ['test'] } },
      acceptance: [{ command: 'npm', args: ['run', 'e2e'] }],
      failing: ['npm run e2e'],
    });
    const result = await run(built);
    expect(result.attempts[0]?.failureType).toBe('MODEL_WEAKNESS');
    expect(result.escalations[0]?.action).toBe('escalate-vertical');
    expect(result.signals?.testsPassed).toBe(true);
    expect(result.signals?.taskCriteriaMet).toBe(false);
  });

  it('records acceptance only after every command passes', async () => {
    const result = await run(
      runnerWith({
        acceptance: [
          { command: 'npm', args: ['run', 'e2e'] },
          { command: 'npm', args: ['run', 'contract'] },
        ],
      }),
    );
    expect(result.outcome).toBe('succeeded');
    expect(result.signals?.taskCriteriaMet).toBe(true);
  });
});

describe('a failed run that changed files is inspected', () => {
  it('validates after failure, so damage can be told from an outage', async () => {
    // `makesBadEdits` reports changed files and then fails validation. Before
    // this, a failed attempt got no validation at all and the classifier saw a
    // single adapter string.
    const built = runnerWith({
      scripts: { [cheapModel().id]: makesBadEdits() },
      commands: { syntax: { command: 'npm', args: ['run', 'typecheck'] } },
      failing: ['npm run typecheck'],
    });

    const result = await run(built);
    const failed = result.attempts.find((attempt) => !attempt.succeeded);

    expect(failed).toBeDefined();
    expect(failed?.failedChecks).toContain('syntax');
  });

  it('does not run the test suite on a failed attempt', async () => {
    // The check has to stay cheap. Running a full suite to explain a run that
    // already failed spends minutes and money for a question syntax answers.
    const built = runnerWith({
      scripts: { [cheapModel().id]: makesBadEdits() },
      commands: {
        syntax: { command: 'npm', args: ['run', 'typecheck'] },
        tests: { command: 'npm', args: ['run', 'test'] },
      },
      failing: ['npm run typecheck'],
    });

    const result = await run(built);
    const failed = result.attempts.find((attempt) => !attempt.succeeded);

    expect(failed?.failedChecks).toContain('syntax');
    expect(failed?.failedChecks).not.toContain('tests');
  });
});
