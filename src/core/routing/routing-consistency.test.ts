/**
 * Routing has to agree with itself.
 *
 * Three places where RoutePilot held two opinions at once, all found by reading
 * rather than by a failing test, because each half was correct on its own.
 *
 * 1. `routeTask` builds a calibrated router and then, whenever shadow policies
 *    are configured, uses `shadow.current` instead — and `ShadowRouter` built
 *    its live engine without the calibration. Switching on a comparison feature
 *    silently reverted the real route to uncorrected prices.
 * 2. Routing projects a recovery with learned probabilities and corrected
 *    expected costs; the runner's escalation recomputed static priors and
 *    passed no costs at all, so the shared selector fell through to
 *    output-token price. The recovery that was priced need not be the one that
 *    runs.
 * 3. `onBudgetExceeded` is permission to spend more. It was read whenever *no*
 *    candidate satisfied budget, risk and latency together, so allowing a
 *    budget fallback also waived the risk and latency caps — on runs where
 *    money was never the binding constraint at all.
 */

import { describe, expect, it } from 'vitest';

import { EscalationEngine } from '../escalation/escalation-engine.js';
import { ModelRegistry } from '../registry/model-registry.js';
import type { CostReconciliation } from '../types/telemetry.js';
import {
  cheapModel,
  featuresFor,
  mediumModel,
  policy,
} from '../../test-support/routing-fixtures.js';
import { CostCalibration } from './cost-calibration.js';
import { RoutingEngine } from './routing-engine.js';
import { ShadowRouter } from '../shadow/shadow-router.js';

const TASK = 'Rename this variable.';
const MODELS = [cheapModel(), mediumModel()];

/** Measured spend saying the cheap model costs far more than projected. */
function reconciliation(): readonly CostReconciliation[] {
  return [
    {
      modelId: cheapModel().id,
      measuredAttempts: 10,
      estimatedCost: 0.1,
      actualCost: 0.4,
      difference: 0.3,
      correctionFactor: 4,
      meanRatio: 4,
      ratioStdDev: 0.3,
    },
  ];
}

function request() {
  return {
    features: featuresFor(TASK),
    policy: policy({ minimumSuccessProbability: 0.5 }),
    operationMode: 'production' as const,
  };
}

describe('shadow policies do not change what is paid', () => {
  it('prices the live decision with measured spend, shadow on or off', () => {
    const models = new ModelRegistry(MODELS);
    const calibration = new CostCalibration(reconciliation(), {
      enabled: true,
      minimumMeasuredAttempts: 5,
      confidence: 1.64,
      maxFactor: 3,
    });

    const direct = new RoutingEngine(models, undefined, undefined, calibration).route(request());
    const viaShadow = new ShadowRouter(models, undefined, undefined, calibration).compare({
      ...request(),
      shadowPolicies: [
        {
          id: 'cheapest-first',
          description: 'a baseline that always takes the cheapest candidate',
          rule: 'cheapest-first',
          learning: 'inherit',
        },
      ],
    }).current;

    const uncorrected = new RoutingEngine(models).route(request());

    const initial = (decision: typeof direct) =>
      decision.evaluations.find((candidate) => candidate.modelId === cheapModel().id)?.cost
        .initial ?? 0;

    // The correction has to bite, or the comparison below proves nothing: a
    // 4x measured ratio raises this price against the configured table.
    expect(initial(direct)).toBeGreaterThan(initial(uncorrected) * 1.5);

    // And the shadow path pays the same price. Before this it returned the raw
    // projection, so turning on a comparison feature changed the bill.
    expect(initial(viaShadow)).toBeCloseTo(initial(direct), 10);
    expect(viaShadow.selectedModelId).toBe(direct.selectedModelId);
  });
});

describe('the recovery that is priced is the recovery that runs', () => {
  it('escalates to the model routing projected, not the cheapest per token', () => {
    // Two candidates a tier up. `expensivePerToken` has the dearer output rate
    // but the better expected total; `cheapPerToken` is the reverse. Ranking on
    // sticker price picks the wrong one, which is exactly what the runner did.
    const current = cheapModel();
    const cheapPerToken = mediumModel({
      id: 'acme/cheap-tokens',
      pricing: { inputPerMillion: 1, outputPerMillion: 2, currency: 'USD' },
    });
    const expensivePerToken = mediumModel({
      id: 'acme/dear-tokens',
      pricing: { inputPerMillion: 4, outputPerMillion: 20, currency: 'USD' },
    });

    const decision = new EscalationEngine().decide({
      originalTask: TASK,
      repositoryRoot: '/workspace',
      branch: null,
      features: featuresFor(TASK),
      currentModel: current,
      attempts: [
        {
          modelId: current.id,
          providerId: current.providerId,
          tier: current.tier,
          succeeded: false,
          failureType: 'MODEL_WEAKNESS',
          cost: 0.01,
          durationMs: 10,
          changedFiles: ['src/a.ts'],
        },
      ],
      classification: {
        failureType: 'MODEL_WEAKNESS',
        confidence: 0.9,
        reason: 'the model could not do it',
        signals: ['weakness.broke-validation'],
        modelAttributable: true,
      },
      limits: { maxEscalationsPerTask: 2, maxRetriesPerModel: 1 },
      totalCost: 0.01,
      elapsedMs: 10,
      eligibleModels: [cheapPerToken, expensivePerToken],
      // What the router projected: the dearer-per-token model is the cheaper
      // path to success, because it is likelier to finish first time.
      projections: new Map([
        [current.id, { successProbability: 0.5, expectedTotalCost: 0.2 }],
        [cheapPerToken.id, { successProbability: 0.75, expectedTotalCost: 0.5 }],
        [expensivePerToken.id, { successProbability: 0.9, expectedTotalCost: 0.2 }],
      ]),
    });

    expect(decision.targetModelId).toBe(expensivePerToken.id);
  });
});

describe('allowing an overspend does not waive the other caps', () => {
  it('selects nothing when every candidate breaks the risk cap', () => {
    // Money is not the binding constraint here: everything is affordable and
    // nothing is acceptable. `allow-fallback` used to reach this branch anyway
    // and pick the cheapest candidate, waiving a limit it was never given
    // permission to touch -- and recording `budgetExceeded: false`, so nothing
    // downstream could notice either.
    const decision = new RoutingEngine(new ModelRegistry(MODELS)).route({
      features: featuresFor(TASK),
      policy: policy({
        minimumSuccessProbability: 0.5,
        requestBudget: 100,
        maxRisk: 0,
        onBudgetExceeded: 'allow-fallback',
      }),
    });

    expect(decision.selectedModelId).toBeNull();
    expect(decision.reason).toContain('risk');
  });

  it('still falls back when money really is the constraint', () => {
    // The other half. Without this, "respect the caps" would just mean
    // "never fall back", and the setting would stop doing its job.
    const decision = new RoutingEngine(new ModelRegistry(MODELS)).route({
      features: featuresFor(TASK),
      policy: policy({
        minimumSuccessProbability: 0.5,
        requestBudget: 0.000_01,
        onBudgetExceeded: 'allow-fallback',
      }),
    });

    expect(decision.selectedModelId).not.toBeNull();
    expect(decision.budgetExceeded).toBe(true);
  });
});
