/**
 * Two comparisons, because one baseline cannot answer both questions.
 *
 * Every attempt was compared against the state the *task* began in. That is the
 * right question for "what did this task do to my repository" and the wrong one
 * for "what is this attempt answerable for", and an escalation chain is where
 * they come apart:
 *
 * ```
 * task baseline   tests FAIL
 * attempt 1       tests PASS   -- repaired, but acceptance still fails
 * attempt 2       tests FAIL   -- re-broke what attempt 1 fixed
 * ```
 *
 * Against the task baseline attempt 2 reads `preexisting-failure` — red at the
 * start, red now — and is excused. Against the state attempt 2 actually began
 * in, it is a `new-failure`, which is what it is.
 *
 * So `attemptAttribution` answers blame and `taskAttribution` answers
 * reporting, and they are allowed to disagree.
 */

import { describe, expect, it } from 'vitest';

import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import { ValidationEngine } from '../execution/validation.js';
import type { CheckCommand } from '../execution/validation.js';
import type { AttributionReport, CheckAttribution } from '../types/execution.js';
import {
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
import type { ExecutorPort } from '../types/run.js';
import { TaskRunner } from './task-runner.js';

const TASK = 'Fix the failing session handling.';
const TESTS: CheckCommand = { command: 'npm', args: ['run', 'test'] };
const ACCEPTANCE: CheckCommand = { command: 'npm', args: ['run', 'e2e'] };

/** The attribution reached for one check in a report. */
function of(report: AttributionReport | null, check = 'tests'): CheckAttribution | undefined {
  return report?.comparisons.find((entry) => entry.check === check)?.attribution;
}

function build(options: {
  failingBefore?: readonly string[];
  scripts?: Record<string, ScriptedRun>;
  acceptance?: readonly CheckCommand[];
  models?: ModelRegistry;
}) {
  const models = options.models ?? new ModelRegistry([cheapModel(), mediumModel()]);
  const commands = new ScriptedCommandRunner(options.failingBefore ?? []);
  const executor = new ScriptedExecutor(options.scripts ?? {}, succeeds(['src/session.ts']));

  const runner = new TaskRunner({
    models,
    router: new RoutingEngine(models),
    executor,
    clock: steppingClock(),
    validation: new ValidationEngine({
      runner: commands,
      commands: { tests: TESTS },
      ...(options.acceptance === undefined ? {} : { acceptance: options.acceptance }),
    }),
  });

  return {
    commands,
    run: () =>
      runner.run({
        requestId: 'attempt-attribution',
        task: TASK,
        workspaceRoot: '/workspace',
        features: featuresFor(TASK),
        policy: policy({ minimumSuccessProbability: 0.5 }),
      }),
  };
}

describe('an attempt is judged against the state it began in', () => {
  it('blames the attempt that re-broke a check an earlier one repaired', async () => {
    // The chain the task baseline cannot attribute. The cheap model repairs the
    // suite but fails the acceptance criterion, so the run escalates; the
    // stronger model then re-breaks the suite.
    const commands = new ScriptedCommandRunner(['npm run test', 'npm run e2e']);
    const models = new ModelRegistry([cheapModel(), mediumModel()]);
    const executor = new ScriptedExecutor({
      // Repairs the suite. Acceptance still fails, so this is not a success.
      [cheapModel().id]: {
        ...succeeds(['src/session.ts']),
        afterExecute: () => commands.setFailing(['npm run e2e']),
      },
      // Re-breaks the suite it was handed green.
      [mediumModel().id]: {
        ...succeeds(['src/session.ts']),
        afterExecute: () => commands.setFailing(['npm run test', 'npm run e2e']),
      },
    });

    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor,
      clock: steppingClock(),
      validation: new ValidationEngine({
        runner: commands,
        commands: { tests: TESTS },
        acceptance: [ACCEPTANCE],
      }),
    }).run({
      requestId: 'repair-then-rebreak',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    const [first, second] = result.attempts;
    expect(second).toBeDefined();

    // Attempt 1 found the suite red and left it green.
    expect(of(first?.attemptAttribution ?? null)).toBe('failure-resolved');

    // Attempt 2 is the one that matters. Against the task baseline it looks
    // like a failure that was always there; against the state it inherited it
    // is a regression, and only the second reading is true of attempt 2.
    expect(of(second?.taskAttribution ?? null)).toBe('preexisting-failure');
    expect(of(second?.attemptAttribution ?? null)).toBe('new-failure');
    expect(second?.attemptAttribution.newRegression).toBe(true);
  });

  it('starts the first attempt from the task baseline', async () => {
    // With one attempt the two comparisons must agree: there is no earlier
    // observation for them to diverge from.
    const built = build({ failingBefore: ['npm run test'] });
    const result = await built.run();

    const first = result.attempts[0];
    expect(of(first?.attemptAttribution ?? null)).toBe('preexisting-failure');
    expect(of(first?.taskAttribution ?? null)).toBe('preexisting-failure');
  });

  it('reports the task-level view on the result itself', async () => {
    const built = build({ failingBefore: ['npm run test'] });
    const result = await built.run();

    expect(of(result.taskAttribution)).toBe('preexisting-failure');
  });

  it('has nothing to attribute when nothing executed', async () => {
    // Null, not an empty report: "nothing was compared" and "compared, and
    // found nothing wrong" are different claims.
    const models = new ModelRegistry([cheapModel()]);
    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor: new ScriptedExecutor({}),
      clock: steppingClock(),
      // A threshold no model reaches, so the router declines.
    }).run({
      requestId: 'no-model',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.999 }),
    });

    expect(result.outcome).toBe('no-model');
    expect(result.taskAttribution).toBeNull();
  });
});

describe('a missing observation is unknown, never stale', () => {
  const SYNTAX: CheckCommand = { command: 'npm', args: ['run', 'typecheck'] };

  it('does not compare against a report two attempts old', async () => {
    // `lastValidation` keeps an older report so a failed run can still say what
    // was checked. Reusing it as a baseline would compare an attempt against a
    // state it never saw.
    //
    // Attempt 1 fails after editing files, so it is validated syntax-only --
    // deliberately cheap, and it produces no verdict on the suite. Whatever the
    // suite looked like when attempt 2 began is therefore genuinely unknown.
    const commands = new ScriptedCommandRunner([]);
    const models = new ModelRegistry([cheapModel(), mediumModel()]);
    const executor = new ScriptedExecutor({
      [cheapModel().id]: {
        result: {
          status: 'failed',
          changedFiles: ['src/session.ts'],
          failureType: 'TOOL_FAILURE',
          errorSummary: 'the edit could not be applied',
        },
        events: [],
        // It leaves the workspace unparseable, which is what makes this the
        // model's doing and escalates to a stronger one.
        afterExecute: () => commands.setFailing(['npm run typecheck']),
      },
      [mediumModel().id]: {
        ...succeeds(['src/session.ts']),
        afterExecute: () => commands.setFailing([]),
      },
    });

    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor,
      clock: steppingClock(),
      limits: { maxRetriesPerModel: 0, maxEscalationsPerTask: 2 },
      validation: new ValidationEngine({
        runner: commands,
        commands: { syntax: SYNTAX, tests: TESTS },
      }),
    }).run({
      requestId: 'stale-baseline',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    const second = result.attempts[1];
    expect(second).toBeDefined();
    // Attempt 1 never produced a verdict on the suite, so attempt 2 inherits no
    // knowledge of it -- and is neither blamed for its state nor credited.
    expect(of(second?.attemptAttribution ?? null)).toBe('unknown-baseline');
    expect(second?.attemptAttribution.newRegression).toBe(false);
    // The task baseline did see it, so the task-level view still can.
    expect(of(second?.taskAttribution ?? null)).not.toBe('unknown-baseline');
  });

  it('keeps the last observation when an attempt changed nothing', async () => {
    // A provider outage before the agent reached the workspace. Dropping the
    // baseline here would blind every later attempt to its own damage because
    // an earlier one never ran -- so the last real observation still stands.
    //
    // A per-call executor rather than a scripted one: the point is that the
    // *same* model behaves differently on the retry, which a fixed script per
    // model cannot express.
    const commands = new ScriptedCommandRunner(['npm run test']);
    const models = new ModelRegistry([cheapModel(), mediumModel()]);

    let calls = 0;
    const executor: ExecutorPort = {
      execute: () => {
        calls += 1;
        return Promise.resolve(
          calls === 1
            ? {
                // Never reached the workspace: nothing changed, nothing checked.
                result: {
                  status: 'failed' as const,
                  changedFiles: [],
                  failureType: 'PROVIDER_FAILURE' as const,
                  errorSummary: 'provider responded 503 Service Unavailable',
                },
                adapterId: 'scripted',
                events: [],
                adapterAttempts: 1,
              }
            : {
                result: { status: 'completed' as const, changedFiles: ['src/session.ts'] },
                adapterId: 'scripted',
                events: [],
                adapterAttempts: 1,
              },
        );
      },
    };

    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor,
      clock: steppingClock(),
      validation: new ValidationEngine({ runner: commands, commands: { tests: TESTS } }),
    }).run({
      requestId: 'outage-then-retry',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    const retried = result.attempts[1];
    expect(retried).toBeDefined();
    // The suite was red at the baseline and is red now. The outage changed
    // nothing, so that comparison survives rather than collapsing to unknown.
    expect(of(retried?.attemptAttribution ?? null)).toBe('preexisting-failure');
    expect(retried?.attemptAttribution.baselineObserved).toBe(true);
  });
});
