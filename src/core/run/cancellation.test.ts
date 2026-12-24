/**
 * Stopping a run part way.
 *
 * What must hold whichever moment the user picks: nothing more is started,
 * nothing is escalated, nothing is held against the model, and the run still
 * reports itself, so what it spent and changed is known.
 */

import { describe, expect, it } from 'vitest';

import { ValidationEngine } from '../execution/validation.js';
import type { CommandOutcome, CommandRequest, CommandRunnerPort } from '../ports.js';
import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import type { ExecutorPort } from '../types/run.js';
import { ScriptedExecutor, steppingClock, succeeds } from '../../test-support/e2e-fixtures.js';
import {
  cheapModel,
  featuresFor,
  mediumModel,
  policy,
} from '../../test-support/routing-fixtures.js';
import { TaskRunner } from './task-runner.js';

const TASK = 'Fix the failing session handling.';

/** Exits with `code`, calling `during` while the nth command is running. */
class Checks implements CommandRunnerPort {
  readonly requests: CommandRequest[] = [];
  constructor(
    private readonly during: (nth: number) => void = () => undefined,
    private readonly code = 0,
  ) {}
  run(request: CommandRequest): Promise<CommandOutcome> {
    this.requests.push(request);
    this.during(this.requests.length);
    return Promise.resolve({
      started: true,
      exitCode: this.code,
      stdout: '',
      stderr: '',
      timedOut: false,
    });
  }
}

function run(executor: ExecutorPort, checks: CommandRunnerPort, signal: AbortSignal) {
  const models = new ModelRegistry([cheapModel(), mediumModel()]);
  return new TaskRunner({
    models,
    router: new RoutingEngine(models),
    executor,
    clock: steppingClock(),
    validation: new ValidationEngine({
      runner: checks,
      commands: { tests: { command: 'npm', args: ['run', 'test'] } },
    }),
  }).run({
    requestId: 'cancel',
    task: TASK,
    workspaceRoot: '/workspace',
    features: featuresFor(TASK),
    policy: policy({ minimumSuccessProbability: 0.5 }),
    signal,
  });
}

describe('cancelling a run', () => {
  it('starts no agent when cancelled during the checks that come first', async () => {
    const controller = new AbortController();
    const executor = new ScriptedExecutor({});
    const result = await run(
      executor,
      new Checks(() => {
        controller.abort();
      }),
      controller.signal,
    );

    expect(executor.calls).toHaveLength(0);
    expect(result).toMatchObject({ outcome: 'cancelled', totalCost: 0, attempts: [] });
    expect(result.reason).toContain('before the agent was started');
  });

  it('is a cancellation even when the agent exits with an error of its own', async () => {
    // Ctrl-C reaches the agent directly as well. Read as the failure it looks
    // like, it would be escalated to a dearer model.
    const controller = new AbortController();
    const executor = new ScriptedExecutor(
      {},
      {
        result: { status: 'failed', changedFiles: ['src/a.ts'], failureType: 'UNKNOWN' },
        afterExecute: () => {
          controller.abort();
        },
      },
    );
    const checks = new Checks();
    const result = await run(executor, checks, controller.signal);

    expect(result.outcome).toBe('cancelled');
    expect(executor.calls).toHaveLength(1);
    expect(result.escalations).toEqual([]);
    expect(result.attempts[0]).toMatchObject({
      failureType: 'USER_CANCELLED',
      changedFiles: ['src/a.ts'],
    });
    expect(result.signals?.userCancelled).toBe(true);
    expect(result.learning?.eligibility).not.toBe('admitted');
    // Only the baseline. Nothing is checked after the user has said stop.
    expect(checks.requests).toHaveLength(1);
  });

  it('does not read an interrupted check as a failing one', async () => {
    const controller = new AbortController();
    const executor = new ScriptedExecutor({}, succeeds(['src/a.ts']));
    // The baseline is the first command. The second is interrupted, and the
    // test runner exits 1 as a real one does.
    let code = 0;
    const checks: CommandRunnerPort = {
      run: () => {
        const exitCode = code;
        if (code === 1) controller.abort();
        code = 1;
        return Promise.resolve({
          started: true,
          exitCode,
          stdout: '',
          stderr: '',
          timedOut: false,
        });
      },
    };
    const result = await run(executor, checks, controller.signal);

    expect(result.outcome).toBe('cancelled');
    expect(result.signals?.testsPassed).toBeNull();
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]?.failedChecks).toEqual([]);
    expect(result.learning?.eligibility).not.toBe('admitted');
  });

  it('leaves a finished, verified run alone', async () => {
    const controller = new AbortController();
    const result = await run(
      new ScriptedExecutor({}, succeeds()),
      new Checks((nth) => {
        // As the last check passes: the work is done and is known to be.
        if (nth === 2) controller.abort();
      }),
      controller.signal,
    );
    expect(result.outcome).toBe('succeeded');
  });
});
