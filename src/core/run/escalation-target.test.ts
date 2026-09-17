/**
 * The runner escalates to the model routing priced.
 *
 * `chooseVerticalTarget` ranks on expected total cost when it is given one and
 * on output-token price when it is not. Routing always supplied it; the runner
 * never did, so the two could name different successors for the same failure --
 * and the expected-cost comparison that is the whole point of this project was
 * projecting a recovery that would not happen.
 *
 * A test of the escalation engine alone cannot catch that: it passed its own
 * arguments and was correct about them. This drives `TaskRunner`, which is the
 * caller that was wrong.
 */

import { describe, expect, it } from 'vitest';

import { ValidationEngine, type CheckCommand } from '../execution/validation.js';
import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import type { RoutingDecision } from '../types/routing.js';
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

const START = cheapModel();
/** Dearer per output token, and the cheaper path to success. */
const DEAR_TOKENS = mediumModel({
  id: 'acme/dear-tokens',
  pricing: { inputPerMillion: 4, outputPerMillion: 20, currency: 'USD' },
});
/** Cheaper per output token, and the dearer path to success. */
const CHEAP_TOKENS = mediumModel({
  id: 'acme/cheap-tokens',
  pricing: { inputPerMillion: 1, outputPerMillion: 2, currency: 'USD' },
});

const MODELS = [START, DEAR_TOKENS, CHEAP_TOKENS];

/**
 * A real decision, with the projections a measured history would produce.
 *
 * Every candidate stays viable — escalation may only move to a model routing
 * was willing to select — and the dearer-per-token model is projected as the
 * cheaper path, which is the case the sticker-price ranking gets wrong.
 */
function decision(): RoutingDecision {
  const routed = new RoutingEngine(new ModelRegistry(MODELS)).route({
    features: featuresFor(TASK),
    policy: policy({ minimumSuccessProbability: 0.5 }),
  });

  const expected: Record<string, { probability: number; total: number }> = {
    [START.id]: { probability: 0.55, total: 0.2 },
    [DEAR_TOKENS.id]: { probability: 0.92, total: 0.2 },
    [CHEAP_TOKENS.id]: { probability: 0.75, total: 0.9 },
  };

  return {
    ...routed,
    selectedModelId: START.id,
    evaluations: routed.evaluations.map((candidate) => {
      const override = expected[candidate.modelId];
      if (override === undefined) return candidate;
      return {
        ...candidate,
        viable: true,
        successProbability: override.probability,
        cost: { ...candidate.cost, expectedTotalToSuccess: override.total },
      };
    }),
  };
}

describe('escalation follows the projection routing made', () => {
  it('moves to the cheapest expected path, not the cheapest per token', async () => {
    // The first model breaks the test suite it was handed green, which earns
    // MODEL_WEAKNESS: an attributable failure, and the only kind that may buy a
    // stronger model.
    const commands = new ScriptedCommandRunner();
    const executor = new ScriptedExecutor({
      [START.id]: {
        ...succeeds(['src/session.ts']),
        afterExecute: () => commands.setFailing(['npm run test']),
      },
    });

    const result = await new TaskRunner({
      models: new ModelRegistry(MODELS),
      executor,
      clock: steppingClock(),
      validation: new ValidationEngine({ runner: commands, commands: { tests: TESTS } }),
    }).run({
      requestId: 'escalation-target',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
      decision: decision(),
    });

    const escalation = result.escalations.find((step) => step.action.startsWith('escalate'));

    expect(escalation?.toModelId).toBe(DEAR_TOKENS.id);
    expect(result.attempts[1]?.modelId).toBe(DEAR_TOKENS.id);
  });
});
