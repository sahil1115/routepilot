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

describe('a task that was not expected to change anything still gets a baseline', () => {
  it('keeps attribution when an explanation task edits files after all', async () => {
    // The optimisation that was considered and rejected. The validation plan
    // says what will be checked *if* nothing changes; it does not say nothing
    // will. Skipping the baseline for a task that looks read-only removes
    // attribution at precisely the moment the guess turns out wrong -- silently,
    // and only in the case where it mattered.
    const EXPLAIN = 'Explain how the session handling works.';
    const commands = new ScriptedCommandRunner([]);
    const models = new ModelRegistry([cheapModel(), mediumModel()]);
    const executor = new ScriptedExecutor(
      {},
      {
        // It was asked to explain, and edited something anyway.
        ...succeeds(['src/session.ts']),
        afterExecute: () => commands.setFailing(['npm run test']),
      },
    );

    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor,
      clock: steppingClock(),
      validation: new ValidationEngine({ runner: commands, commands: { tests: TESTS } }),
    }).run({
      requestId: 'explanation-that-edited',
      task: EXPLAIN,
      workspaceRoot: '/workspace',
      features: featuresFor(EXPLAIN),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    const first = result.attempts[0];
    expect(first).toBeDefined();
    // The suite was green beforehand and is red now, and that was observed --
    // rather than being unknown because nobody thought it worth checking.
    expect(of(first?.attemptAttribution ?? null)).toBe('new-failure');
    expect(first?.attemptAttribution.baselineObserved).toBe(true);
  });
});

describe('edits from an abandoned execution do not escape validation', () => {
  it('validates when any execution touched the workspace', async () => {
    // `result.changedFiles` describes only the execution that produced the
    // result. An execution that edits and fails, followed by a retry that
    // completes having changed nothing, reports an untouched workspace -- and
    // for a task whose plan is empty when nothing changed, that means no checks
    // run at all and the edits are never looked at.
    const EXPLAIN = 'Explain how the session handling works.';
    const commands = new ScriptedCommandRunner([]);
    const models = new ModelRegistry([cheapModel()]);

    const executor: ExecutorPort = {
      execute: () =>
        Promise.resolve({
          // The final execution changed nothing...
          result: { status: 'completed' as const, changedFiles: [] },
          adapterId: 'scripted',
          events: [],
          adapterAttempts: 2,
          // ...but an earlier one did, and its edits are still on disk.
          touchedWorkspace: true,
        }),
    };

    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor,
      clock: steppingClock(),
      validation: new ValidationEngine({ runner: commands, commands: { tests: TESTS } }),
    }).run({
      requestId: 'abandoned-edits',
      task: EXPLAIN,
      workspaceRoot: '/workspace',
      features: featuresFor(EXPLAIN),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    // The suite ran. Without the carried flag the plan would have been empty
    // and this would be `unverified` with nothing checked.
    expect(result.signals?.testsPassed).not.toBeNull();
    expect(result.attempts[0]?.attemptAttribution.comparisons.length).toBeGreaterThan(0);
  });
});

describe('a stated baseline is the task’s starting point, not every attempt’s', () => {
  it('still attributes a re-break to the attempt that caused it', async () => {
    // The override replaced the baseline on *every* attempt, so an escalation
    // chain became unattributable: one attempt repairs a check, the next
    // re-breaks it, and comparing the second against the task's starting state
    // reads that as inherited.
    const commands = new ScriptedCommandRunner(['npm run test']);
    const models = new ModelRegistry([cheapModel(), mediumModel()]);
    const executor = new ScriptedExecutor({
      [cheapModel().id]: {
        ...succeeds(['src/session.ts']),
        afterExecute: () => commands.setFailing(['npm run e2e']),
      },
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
      repositoryBrokenBeforeRun: true,
      validation: new ValidationEngine({
        runner: commands,
        commands: { tests: TESTS },
        acceptance: [{ command: 'npm', args: ['run', 'e2e'] }],
      }),
    }).run({
      requestId: 'stated-then-observed',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    const second = result.attempts[1];
    expect(second).toBeDefined();
    // The task did start broken, and that stays true...
    expect(of(second?.taskAttribution ?? null)).toBe('preexisting-failure');
    // ...but this attempt began with a green suite and broke it.
    expect(of(second?.attemptAttribution ?? null)).toBe('new-failure');
  });

  it('does not claim a stated baseline was observed', async () => {
    // `baselineObserved` is what an audit reads to know whether anyone looked.
    // Claiming observation for a value the caller supplied would put a
    // falsehood into the one table that exists to be trusted.
    const models = new ModelRegistry([cheapModel()]);
    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor: new ScriptedExecutor({}, succeeds(['src/session.ts'])),
      clock: steppingClock(),
      repositoryBrokenBeforeRun: true,
      validation: new ValidationEngine({
        runner: new ScriptedCommandRunner(['npm run test']),
        commands: { tests: TESTS },
      }),
    }).run({
      requestId: 'stated-provenance',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    expect(result.taskAttribution?.baselineObserved).toBe(false);
    // The comparison still works -- the verdicts are stated, not absent.
    expect(of(result.taskAttribution)).toBe('preexisting-failure');
  });
});

describe('a failed attempt keeps the adapter’s own account of why', () => {
  it('does not discard it when classification lands on UNKNOWN', async () => {
    // `failureReason` is the classifier's conclusion, and for UNKNOWN that
    // conclusion is "could not be identified" by definition. Without the
    // adapter's own summary a failed run has nothing left to diagnose it from
    // -- which is exactly what happened to a real verification run: the harness
    // read a field that does not exist, printed `?`, and the reason was gone.
    const models = new ModelRegistry([cheapModel()]);
    const executor: ExecutorPort = {
      execute: () =>
        Promise.resolve({
          result: {
            status: 'failed' as const,
            changedFiles: [],
            errorSummary: 'the agent exited 1 with no parseable output',
          },
          adapterId: 'scripted',
          events: [],
          adapterAttempts: 1,
        }),
    };

    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor,
      clock: steppingClock(),
    }).run({
      requestId: 'diagnosable',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    const attempt = result.attempts[0];
    expect(attempt?.failureType).toBe('UNKNOWN');
    expect(attempt?.adapterErrorSummary).toBe('the agent exited 1 with no parseable output');
  });
});
