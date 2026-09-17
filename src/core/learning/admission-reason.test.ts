/**
 * One gate, and three separate facts about what became of a run.
 *
 * `observationFromOutcome` and `predictionFromDecision` were written to refuse
 * the same things for the same reasons, and said so in a comment. Phase 27 then
 * added a rule to one and not the other, and the comment quietly became false —
 * calibration would have scored predictions from runs learning refused. A
 * comment claiming parity is what failed, so the predicate is now shared and
 * the parity is asserted rather than described.
 *
 * The three facts are separate because they fail separately. Good evidence
 * teaches nothing when learning is switched off; an attempted update teaches
 * nothing durable when the write fails; and a refused one never reached either
 * question. One "did we learn from this" flag cannot tell those apart.
 */

import { describe, expect, it, vi } from 'vitest';

import type { TaskOutcome } from '../types/outcome.js';
import type { LearnedStats } from '../types/learning.js';
import { OutcomeRecorder, emptyOutcome } from '../outcome/outcome-recorder.js';
import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import { ValidationEngine } from '../execution/validation.js';
import { predictionFromDecision } from '../calibration/tracking.js';
import {
  ScriptedCommandRunner,
  ScriptedExecutor,
  steppingClock,
  succeeds,
} from '../../test-support/e2e-fixtures.js';
import { cheapModel, featuresFor, policy } from '../../test-support/routing-fixtures.js';
import { TaskRunner } from '../run/task-runner.js';
import { LearnedSuccessModel, admissionReason, observationFromOutcome } from './success-model.js';

const TASK = 'Rename this variable.';

function outcome(overrides: Parameters<typeof emptyOutcome>[1] = {}): TaskOutcome {
  return emptyOutcome('admission', {
    taskType: 'bug-fix',
    scope: 'single-file',
    modelsUsed: [cheapModel().id],
    ...overrides,
  });
}

/** Every distinct way a run can be refused, and one that is not. */
const CASES: [string, TaskOutcome][] = [
  ['admitted', outcome({ testsPassed: true })],
  ['not model attributable', outcome({ testsPassed: true, failureType: 'ENVIRONMENT_FAILURE' })],
  ['nothing evaluated', outcome()],
  ['too little evidence', outcome({ syntaxValid: true, lintPassed: true })],
  // Above the floor, and still nothing that *checked* the work. A user saying
  // yes is a signal about satisfaction, not a verdict on the code.
  [
    'hygiene and a user signal',
    outcome({ syntaxValid: true, lintPassed: true, userAccepted: true }),
  ],
  ['escalated', outcome({ testsPassed: true, escalationCount: 1 })],
  ['two models', outcome({ testsPassed: true, modelsUsed: ['a/one', 'b/two'] })],
  ['no model at all', outcome({ testsPassed: true, modelsUsed: [] })],
];

describe('learning and calibration refuse the same runs', () => {
  it.each(CASES)('agrees on %s', (_label, record) => {
    const score = new OutcomeRecorder().score(record);
    const admitted = admissionReason(record, score) === 'admitted';

    // The assertion the comment used to make. Learning first...
    expect(observationFromOutcome(record, score) !== null).toBe(admitted);

    // ...and calibration, which has two refusals of its own on top and so can
    // only ever be stricter, never looser.
    const decision = new RoutingEngine(new ModelRegistry([cheapModel()])).route({
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });
    const prediction = predictionFromDecision(decision, record, score, {
      requestId: 'admission',
      scope: 'single-file',
      at: 1,
    });
    if (!admitted) expect(prediction).toBeNull();
  });

  it('names the rule that refused, not merely that one did', () => {
    const named = (record: TaskOutcome) =>
      admissionReason(record, new OutcomeRecorder().score(record));

    expect(named(outcome({ testsPassed: true }))).toBe('admitted');
    expect(named(outcome({ testsPassed: true, failureType: 'ENVIRONMENT_FAILURE' }))).toBe(
      'not-model-attributable',
    );
    // Nothing evaluated. Reported as such rather than as "not the model's
    // fault", which is true of it but says far less.
    expect(named(outcome())).toBe('no-score');
    // Enough evidence by weight -- 0.30 -- but nothing ran against the code, so
    // nothing here says it does the right thing.
    expect(named(outcome({ syntaxValid: true, lintPassed: true, userAccepted: true }))).toBe(
      'no-substantive-evidence',
    );
    // Acceptance does count. It is the user's own command, saying what this
    // task had to achieve, and the agent does not get to grade it -- so a
    // workspace with no test script is no longer unable to teach the router
    // anything whatever it does.
    expect(named(outcome({ syntaxValid: true, taskCriteriaMet: true }))).toBe('admitted');
    expect(named(outcome({ testsPassed: true, escalationCount: 1 }))).toBe('escalated');
    expect(named(outcome({ testsPassed: true, modelsUsed: [] }))).toBe('multiple-models');
  });

  it('separates too little evidence from the wrong kind', () => {
    // `build` alone is weight 0.20 -- substantive, but under the floor. The two
    // rules catch different things and neither subsumes the other.
    expect(
      admissionReason(
        outcome({ buildPassed: true }),
        new OutcomeRecorder().score(outcome({ buildPassed: true })),
      ),
    ).toBe('insufficient-evidence');
  });
});

describe('eligible, attempted and persisted are three facts', () => {
  function build(options: { learner?: LearnedSuccessModel; failing?: readonly string[] }) {
    const models = new ModelRegistry([cheapModel()]);
    const commands = new ScriptedCommandRunner(options.failing ?? []);

    return new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor: new ScriptedExecutor({}, succeeds(['src/a.ts'])),
      clock: steppingClock(),
      ...(options.learner === undefined ? {} : { learned: options.learner }),
      validation: new ValidationEngine({
        runner: commands,
        commands: { tests: { command: 'npm', args: ['run', 'test'] } },
      }),
    }).run({
      requestId: 'three-facts',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });
  }

  it('reports eligibility even when learning is switched off', () => {
    // "Learning is off" and "this run taught nothing" are different facts, and
    // only the second is about the run. Collapsing them would make an audit
    // unable to tell a deliberate setting from a refused outcome.
    return build({}).then((result) => {
      expect(result.learning?.eligibility).toBe('admitted');
      expect(result.learning?.attempted).toBe(false);
      expect(result.learning?.persisted).toBeNull();
    });
  });

  it('does not claim persistence a store never acknowledged', async () => {
    // The default store persists nothing. The in-memory buckets are updated
    // regardless, so inferring "stored" from the call returning would be a
    // claim nothing supports.
    const learner = new LearnedSuccessModel();
    const result = await build({ learner });

    expect(result.learning?.attempted).toBe(true);
    expect(result.learning?.persisted).toBe(false);
  });

  it('reports persistence when the store acknowledges the write', async () => {
    const saved: LearnedStats[] = [];
    const learner = new LearnedSuccessModel({
      enabled: true,
      loadLearnedStats: () => [],
      saveLearnedStats: (stats) => {
        saved.push(...stats);
        return true;
      },
    });

    const result = await build({ learner });

    expect(result.learning?.persisted).toBe(true);
    expect(saved).toHaveLength(1);
  });

  it('reports a failed write as not persisted, not as unknown', async () => {
    // SQLite reports such a failure through `onProblem` and then swallows it.
    // Without the store answering, the caller could only assume.
    const learner = new LearnedSuccessModel({
      enabled: true,
      loadLearnedStats: () => [],
      saveLearnedStats: () => false,
    });
    const observe = vi.spyOn(learner, 'observe');

    const result = await build({ learner });

    expect(observe).toHaveBeenCalledTimes(1);
    expect(result.learning?.attempted).toBe(true);
    expect(result.learning?.persisted).toBe(false);
  });

  it('names the refusal for a run that established nothing', async () => {
    // No command is configured, so nothing produced a verdict. That refusal
    // belongs to the run rather than to the outcome record, and is still named.
    const models = new ModelRegistry([cheapModel()]);
    const result = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor: new ScriptedExecutor({}, succeeds(['src/a.ts'])),
      clock: steppingClock(),
      learned: new LearnedSuccessModel(),
      validation: new ValidationEngine({ runner: new ScriptedCommandRunner([]) }),
    }).run({
      requestId: 'unverified',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    expect(result.outcome).toBe('unverified');
    expect(result.learning?.eligibility).toBe('unverified');
    expect(result.learning?.attempted).toBe(false);
  });
});
