/**
 * "Not the model's fault" and "a better model cannot help" are different.
 *
 * Collapsing them is what made this go wrong in both directions. Before the
 * baseline existed, an inherited failing suite was read as model weakness and
 * bought a more expensive model that could not possibly fix it. Once the
 * baseline arrived, the same suite became a `REPOSITORY_PROBLEM` and RoutePilot
 * told the user *"the repository is in a state no model can work around — could
 * you fix that first?"* — when fixing it may have been precisely the task.
 *
 * So the two decisions are separated here. A pre-existing failure stops the
 * model being blamed, and on its own does not buy a stronger one. Independent
 * evidence that the *task* is unmet still does.
 */

import { describe, expect, it, vi } from 'vitest';

import { EscalationEngine } from './escalation-engine.js';
import { LearnedSuccessModel } from '../learning/success-model.js';
import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import { ValidationEngine } from '../execution/validation.js';
import type { CheckCommand } from '../execution/validation.js';
import type { FailureClassification } from '../types/execution.js';
import type { EscalationContext } from './escalation-engine.js';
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
import { TaskRunner } from '../run/task-runner.js';

const TASK = 'Fix the failing session tests.';
const TESTS: CheckCommand = { command: 'npm', args: ['run', 'test'] };
const ACCEPTANCE: CheckCommand = { command: 'npm', args: ['run', 'e2e'] };
/** Green at the baseline, so breaking it is a regression rather than history. */
const SYNTAX: CheckCommand = { command: 'npm', args: ['run', 'typecheck'] };

function repositoryProblem(signals: readonly string[]): EscalationContext {
  const classification: FailureClassification = {
    failureType: 'REPOSITORY_PROBLEM',
    confidence: 0.85,
    reason: 'the repository was already failing',
    signals,
    modelAttributable: false,
  };

  return {
    originalTask: TASK,
    repositoryRoot: '/workspace',
    branch: 'main',
    features: featuresFor(TASK),
    currentModel: cheapModel(),
    attempts: [
      {
        modelId: cheapModel().id,
        providerId: 'acme',
        tier: 'cheap',
        succeeded: false,
        failureType: 'REPOSITORY_PROBLEM',
        cost: 0.01,
        durationMs: 1_000,
        changedFiles: ['src/session.ts'],
        failedChecks: ['tests'],
      },
    ],
    classification,
    limits: { maxEscalationsPerTask: 2, maxRetriesPerModel: 1 },
    totalCost: 0.01,
    elapsedMs: 1_000,
    eligibleModels: [cheapModel(), mediumModel()],
  };
}

/** A run against a repository whose suite was already red. */
function build(options: {
  acceptance?: readonly CheckCommand[];
  failingAfter?: readonly string[];
  /** One model, so nothing is refused merely for being a multi-model outcome. */
  soleModel?: boolean;
}) {
  const models = new ModelRegistry(
    options.soleModel === true ? [cheapModel()] : [cheapModel(), mediumModel()],
  );
  const commands = new ScriptedCommandRunner(['npm run test']);
  const learned = new LearnedSuccessModel();
  const observe = vi.spyOn(learned, 'observe');

  const executor = new ScriptedExecutor(
    {},
    {
      ...succeeds(['src/session.ts']),
      ...(options.failingAfter === undefined
        ? {}
        : { afterExecute: () => commands.setFailing(options.failingAfter ?? []) }),
    },
  );

  return {
    observe,
    run: () =>
      new TaskRunner({
        models,
        router: new RoutingEngine(models),
        executor,
        learned,
        clock: steppingClock(),
        validation: new ValidationEngine({
          runner: commands,
          commands: { tests: TESTS, syntax: SYNTAX },
          ...(options.acceptance === undefined ? {} : { acceptance: options.acceptance }),
        }),
      }).run({
        requestId: 'blame-vs-capability',
        task: TASK,
        workspaceRoot: '/workspace',
        features: featuresFor(TASK),
        policy: policy({ minimumSuccessProbability: 0.5 }),
      }),
  };
}

describe('an inherited failure does not buy a stronger model', () => {
  it('asks rather than escalating', async () => {
    const result = await build({}).run();

    expect(result.escalations[0]?.action).toBe('ask-user');
    expect(result.escalations.map((step) => step.action)).not.toContain('escalate-vertical');
    expect(result.escalations.map((step) => step.action)).not.toContain('escalate-horizontal');
  });

  it('stops short of claiming the repository is unworkable', () => {
    // It may be exactly what RoutePilot was asked to work on. The old wording
    // asserted otherwise, and told the user to fix it themselves first.
    const decision = new EscalationEngine().decide(
      repositoryProblem(['signal.pre-existing-failure']),
    );

    expect(decision.action).toBe('ask-user');
    expect(decision.reason).not.toMatch(/no model can work around/i);
    expect(decision.question).toMatch(/already failing before the run/i);
    // And it names the mechanism that would let RoutePilot judge for itself.
    expect(decision.question).toMatch(/routing\.acceptance/);
  });

  it('still says so for a repository that really is unworkable', () => {
    // A merge conflict or an unresolved dependency is a different claim, and
    // the useful wording for it survives.
    const decision = new EscalationEngine().decide(repositoryProblem(['text.repository']));

    expect(decision.reason).toMatch(/no model can work around/i);
    expect(decision.question).toMatch(/merge conflict|unresolved dependencies/i);
  });
});

describe('evidence that the task is unmet still does', () => {
  it('escalates when an acceptance criterion fails, red suite or not', async () => {
    // The distinction this phase exists for. The suite was already failing, so
    // the model is not blamed for it — but the configured criterion says the
    // task was not done, and a stronger model might do it.
    const built = build({
      acceptance: [ACCEPTANCE],
      failingAfter: ['npm run test', 'npm run e2e'],
    });
    const result = await built.run();

    expect(result.attempts[0]?.failureType).toBe('MODEL_WEAKNESS');
    expect(result.escalations[0]?.action).toBe('escalate-vertical');
    // And it is blamed for the right thing: the criterion it did not meet, not
    // a suite that was red before it started.
    expect(result.attempts[0]?.failureReason).toMatch(/acceptance criteria/i);
    expect(result.attempts[0]?.failureReason).not.toMatch(/passing before/i);
  });

  it('escalates when the attempt broke something that was passing', async () => {
    // The suite was already red; the typecheck was not. Breaking the typecheck
    // is this attempt's doing, and that is worth a stronger model.
    const built = build({ failingAfter: ['npm run test', 'npm run typecheck'] });
    const result = await built.run();

    expect(result.attempts[0]?.failureType).toBe('MODEL_WEAKNESS');
    expect(result.attempts[0]?.failureReason).toMatch(/passing before/i);
    expect(result.escalations[0]?.action).toBe('escalate-vertical');
  });
});

describe('an inherited failure is not evidence about the model', () => {
  it('blames the attempt for what it broke, and trains on nothing else', async () => {
    // The subtler half of the defect. The typecheck was green and the model
    // broke it -- worth 0.10 -- while the suite was red the whole time and is
    // worth 0.30. Scored together they reached the evidence floor and marked
    // the model down for both.
    //
    // One model, so the multi-model rule cannot be what refuses this.
    const built = build({
      soleModel: true,
      failingAfter: ['npm run test', 'npm run typecheck'],
    });
    const result = await built.run();

    // Still correctly blamed: it did break the typecheck.
    expect(result.attempts[0]?.failureType).toBe('MODEL_WEAKNESS');
    // But 0.10 of evidence is not enough to teach anything, and the inherited
    // suite failure no longer makes up the difference.
    expect(built.observe).not.toHaveBeenCalled();
  });
});

describe('a satisfied task is not escalated over an unrelated red suite', () => {
  it('does not buy a stronger model when the criterion passed', async () => {
    // The spending defect from the other side. The suite was already failing
    // and has nothing to do with the task; the acceptance criterion -- the one
    // check that judges whether the task was done -- passed. Escalating here
    // would pay a more capable model to fix something nobody asked about.
    const built = build({ acceptance: [ACCEPTANCE] });
    const result = await built.run();

    expect(result.signals?.taskCriteriaMet).toBe(true);
    expect(result.signals?.testsPassed).toBe(false);
    expect(result.escalations.map((step) => step.action)).not.toContain('escalate-vertical');
    expect(result.escalations.map((step) => step.action)).not.toContain('escalate-horizontal');
    expect(built.observe).not.toHaveBeenCalled();
  });
});

describe('the substantive gate reads the filtered evidence', () => {
  it('refuses when the only substantive verdict was inherited', async () => {
    // The suite was red before this attempt and is red after, so it says
    // nothing about the model and is filtered out. What remains attributable is
    // the typecheck the attempt broke: 0.10, under the 0.25 floor.
    //
    // Read against the *unfiltered* outcome, the failing suite would carry it
    // over the floor and the model would be marked down for a failure it
    // inherited. That is the leak this closes, and the reason given names which
    // rule refused rather than merely that one did.
    const built = build({
      soleModel: true,
      failingAfter: ['npm run test', 'npm run typecheck'],
    });
    const result = await built.run();

    expect(result.attempts[0]?.failureType).toBe('MODEL_WEAKNESS');
    expect(result.learning?.eligibility).toBe('insufficient-evidence');
    expect(built.observe).not.toHaveBeenCalled();
  });

  it('admits a failed acceptance criterion, which is the user’s own check', async () => {
    // Acceptance commands are written by the user and say what this task had to
    // achieve; the agent does not grade them. A criterion this attempt failed
    // is evidence about the model, and a workspace verified only that way used
    // to teach the router nothing whatever it did.
    const built = build({
      soleModel: true,
      acceptance: [ACCEPTANCE],
      failingAfter: ['npm run e2e'],
    });
    const result = await built.run();

    expect(result.learning?.eligibility).toBe('admitted');
    expect(built.observe).toHaveBeenCalled();
  });
});
