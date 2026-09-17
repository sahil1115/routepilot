/**
 * A check that was killed says nothing about the model.
 *
 * `ValidationEngine` reported a timeout as `passed: false`, which made
 * RoutePilot's own deadline into evidence against whoever happened to be
 * running: a failing acceptance check is the strongest signal of model
 * weakness there is, so a hanging command could buy an escalation to a more
 * expensive model and teach the router that the cheap one had failed. Neither
 * conclusion was supported by anything that happened.
 *
 * `docs/SECURITY.md` had promised for several releases that a timed-out command
 * is reported as *not run*, and it was not true. These drive the production
 * runner to the end and assert on what a user and a learner would actually be
 * told.
 */

import { describe, expect, it } from 'vitest';

import { ValidationEngine, type CheckCommand } from '../execution/validation.js';
import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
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

const TASK = 'Fix the failing session handling.';
const TESTS: CheckCommand = { command: 'npm', args: ['run', 'test'] };
const ACCEPTANCE: CheckCommand = { command: 'npm', args: ['run', 'e2e'] };

/** A run whose acceptance command hangs and is killed. */
function build(options: { timingOut: readonly string[]; failing?: readonly string[] }) {
  const models = new ModelRegistry([cheapModel(), mediumModel()]);
  const commands = new ScriptedCommandRunner(options.failing ?? [], options.timingOut);

  return new TaskRunner({
    models,
    router: new RoutingEngine(models),
    executor: new ScriptedExecutor({}, succeeds(['src/session.ts'])),
    clock: steppingClock(),
    validation: new ValidationEngine({
      runner: commands,
      commands: { tests: TESTS },
      acceptance: [ACCEPTANCE],
    }),
  }).run({
    requestId: 'timeout',
    task: TASK,
    workspaceRoot: '/workspace',
    features: featuresFor(TASK),
    policy: policy({ minimumSuccessProbability: 0.5 }),
  });
}

describe('a timed-out check is not a failed check', () => {
  it('does not report the task as done, and does not blame the model', async () => {
    const result = await build({ timingOut: ['npm run e2e'] });

    // Nothing established that the task was met, so the run cannot claim it.
    expect(result.signals?.taskCriteriaMet).toBeNull();
    expect(result.outcome).toBe('unverified');

    // And nothing was attributed to the model. MODEL_WEAKNESS is the only
    // failure type that may move a belief about a model's ability.
    expect(result.attempts.every((attempt) => attempt.failureType !== 'MODEL_WEAKNESS')).toBe(true);
  });

  it('buys no escalation with a deadline nobody else caused', async () => {
    const result = await build({ timingOut: ['npm run e2e'] });

    expect(result.escalations.filter((step) => step.action.startsWith('escalate'))).toHaveLength(0);
    expect(result.attempts).toHaveLength(1);
  });

  it('teaches the learner nothing from an unfinished check', async () => {
    const result = await build({ timingOut: ['npm run e2e'] });

    // The tests check still ran and passed, so this is not simply "no evidence
    // at all" -- it is that the acceptance verdict, the one that would have
    // settled whether the task was done, never arrived.
    expect(result.signals?.testsPassed).toBe(true);
    expect(result.signals?.taskCriteriaMet).toBeNull();
  });

  it('still fails a check that genuinely failed', async () => {
    // The distinction has to cut both ways, or "unknown" becomes a way to
    // excuse real failures.
    const result = await build({ timingOut: [], failing: ['npm run e2e'] });

    expect(result.signals?.taskCriteriaMet).toBe(false);
    expect(result.outcome).not.toBe('succeeded');
  });
});
