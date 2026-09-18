/**
 * One run, one spending limit.
 *
 * `--budget` was applied as a routing policy override, and the runner built its
 * execution limits from the configuration file. So `--budget 0.10` against a
 * configured `budgets.request` of `1.00` routed as though the limit were ten
 * cents and then allowed the run to spend a pound: the flag chose the model and
 * the file governed the money.
 *
 * The runner's own projection had the same shape of problem. It priced the next
 * attempt from raw token rates while routing used the *corrected* price, which
 * on real traffic was four times higher — so the check that decides whether to
 * start another attempt was reading a number the same run had already
 * established was too low.
 */

import { describe, expect, it } from 'vitest';

import { AgentRegistry } from '../adapters/registry.js';
import { FakeAgentAdapter } from '../adapters/fake/adapter.js';
import { parseConfig } from '../config/schema.js';
import { toEscalationLimits } from '../config/policy.js';
import { TaskClassifier } from '../core/analysis/task-classifier.js';
import { NOT_ASSESSED } from '../core/calibration/gate.js';
import { stageTimings } from '../core/perf/timings.js';
import { ModelRegistry } from '../core/registry/model-registry.js';
import { RoutingEngine } from '../core/routing/routing-engine.js';
import type { RoutingDecision } from '../core/types/routing.js';
import { cheapModel, featuresFor, mediumModel, policy } from '../test-support/routing-fixtures.js';
import type { RouteResult } from './route.js';
import { renderRun, runTask } from './run.js';

const TASK = 'Rename this variable.';
const MODELS = [cheapModel(), mediumModel()];

function config(requestBudget: number) {
  return parseConfig({
    version: 1,
    providers: [
      {
        id: 'acme',
        displayName: 'Acme',
        kind: 'cloud',
        auth: { kind: 'apiKey', envVar: 'ACME_API_KEY' },
      },
    ],
    models: MODELS,
    budgets: { request: requestBudget, currency: 'USD' },
  });
}

function decisionFor(requestBudget: number): RoutingDecision {
  return new RoutingEngine(new ModelRegistry(MODELS)).route({
    features: featuresFor(TASK),
    policy: policy({ minimumSuccessProbability: 0.5, requestBudget }),
  });
}

function routeResult(decision: RoutingDecision): RouteResult {
  return {
    analysis: {
      classification: new TaskClassifier().classify({ prompt: TASK }),
      snapshot: undefined as unknown as RouteResult['analysis']['snapshot'],
      features: featuresFor(TASK),
      timings: { analysisMs: 0, featureExtractionMs: 0 },
    },
    decision,
    calibration: NOT_ASSESSED,
    shadow: null,
    timings: stageTimings({ analysisMs: 0, featureExtractionMs: 0, routingMs: 0 }),
  };
}

function registry(): AgentRegistry {
  const agents = new AgentRegistry();
  agents.register(new FakeAgentAdapter());
  return agents;
}

/**
 * The same decision, with every candidate repriced.
 *
 * Stands in for what cost calibration does after measured spend comes in: the
 * projection on the decision rises, while raw token pricing does not move.
 */
function repriced(decision: RoutingDecision, initial: number): RoutingDecision {
  return {
    ...decision,
    evaluations: decision.evaluations.map((candidate) => ({
      ...candidate,
      cost: { ...candidate.cost, initial },
    })),
  };
}

/** An adapter that reports far more usage than the run was projected to need. */
function spendingRegistry(): AgentRegistry {
  const agents = new AgentRegistry();
  agents.register(
    new FakeAgentAdapter({
      script: {
        result: {
          status: 'completed',
          changedFiles: ['src/a.ts'],
          usage: { inputTokens: 10_000_000, outputTokens: 1_000_000 },
        },
      },
    }),
  );
  return agents;
}

describe('the budget that chose the model governs the run', () => {
  it('carries an overriding request budget into the execution limits', () => {
    // The unit of the defect. Both arguments come from the same command; only
    // the second reflects `--budget`.
    expect(toEscalationLimits(config(1), 0.1).maxTotalCost).toBe(0.1);
    expect(toEscalationLimits(config(1)).maxTotalCost).toBe(1);
  });

  it('stops escalating when the overriding budget is already spent', async () => {
    // A configured budget of 1.00 and a route decided under 0.20. Both models
    // remain viable under that decision -- so the escalation target exists, and
    // the only question left is whether its projected 0.60 fits the limit in
    // force. Against the flag it does not; against the file it would.
    const result = await runTask({
      config: config(1),
      workspaceRoot: '/workspace',
      task: TASK,
      env: {},
      route: routeResult(repriced(decisionFor(0.2), 0.6)),
      registry: registry(),
      execute: true,
      forceEscalation: 'model-weakness',
    });

    expect(result.run?.attempts).toHaveLength(1);
    expect(result.run?.outcome).toBe('stopped');
    expect(result.run?.reason).toContain('limit');
  });

  it('lets the same run proceed when the configured budget applies', async () => {
    // The control. Identical in every respect -- same models, same repricing,
    // same injected failure -- but for the budget the route was decided under.
    // So the stop above is the limit, and not the fixture.
    const result = await runTask({
      config: config(1),
      workspaceRoot: '/workspace',
      task: TASK,
      env: {},
      route: routeResult(repriced(decisionFor(1), 0.6)),
      registry: registry(),
      execute: true,
      forceEscalation: 'model-weakness',
    });

    expect(result.run?.attempts).toHaveLength(2);
  });
});

describe('the runner projects with the price the router corrected', () => {
  it('refuses an attempt the corrected projection cannot afford', async () => {
    // Raw pricing puts the escalation target at 0.135, comfortably inside the
    // 0.50 limit. The decision says it now costs 0.60 -- which is what a
    // measured correction looks like after real spend comes in -- so it does
    // not fit. Reading the raw price here would have started the attempt.
    const result = await runTask({
      config: config(0.5),
      workspaceRoot: '/workspace',
      task: TASK,
      env: {},
      route: routeResult(repriced(decisionFor(0.5), 0.6)),
      registry: registry(),
      execute: true,
      forceEscalation: 'model-weakness',
    });

    expect(result.run?.attempts).toHaveLength(1);
    expect(result.run?.outcome).toBe('stopped');
  });

  it('allows it when the corrected projection fits', async () => {
    const result = await runTask({
      config: config(0.5),
      workspaceRoot: '/workspace',
      task: TASK,
      env: {},
      route: routeResult(repriced(decisionFor(0.5), 0.01)),
      registry: registry(),
      execute: true,
      forceEscalation: 'model-weakness',
    });

    expect(result.run?.attempts).toHaveLength(2);
  });
});

describe('spending past the limit is reported, not discovered later', () => {
  it('says so when a finished run cost more than its limit', async () => {
    // Nothing here is a defect in RoutePilot: an attempt was started because it
    // was projected to fit, and it cost more than projected. That can happen
    // whenever another tool is doing the spending, so the run says it plainly.
    const result = await runTask({
      config: config(0.05),
      workspaceRoot: '/workspace',
      task: TASK,
      env: {},
      route: routeResult(repriced(decisionFor(0.05), 0.0001)),
      // Projected at a hundredth of a cent, and it then reports a million
      // tokens. The attempt was affordable when it started and was not when it
      // finished, which is the only way past this limit.
      registry: spendingRegistry(),
      execute: true,
    });

    expect(result.run?.totalCost).toBeGreaterThan(0.05);
    expect(result.run?.overspend).not.toBeNull();
    expect(renderRun(result)).toContain('spent over limit');
  });

  it('says nothing when the run stayed inside its limit', async () => {
    const result = await runTask({
      config: config(1),
      workspaceRoot: '/workspace',
      task: TASK,
      env: {},
      route: routeResult(decisionFor(1)),
      registry: registry(),
      execute: true,
    });

    expect(result.run?.overspend).toBeNull();
    expect(renderRun(result)).not.toContain('spent over limit');
  });
});

describe('the run says whether the next model was briefed', () => {
  it('marks an escalated attempt as briefed', async () => {
    // The output said nothing about the handoff either way, which is part of
    // how an escalation came to be described as proving one it never
    // delivered. A column that is present only when it has something to say.
    const result = await runTask({
      config: config(1),
      workspaceRoot: '/workspace',
      task: TASK,
      env: {},
      route: routeResult(decisionFor(1)),
      registry: registry(),
      execute: true,
      forceEscalation: 'model-weakness',
    });

    const rendered = renderRun(result);

    expect(result.run?.attempts[1]?.handoff).not.toBeNull();
    expect(rendered).toContain('briefed');
  });

  it('says nothing about briefing on a single-attempt run', async () => {
    const result = await runTask({
      config: config(1),
      workspaceRoot: '/workspace',
      task: TASK,
      env: {},
      route: routeResult(decisionFor(1)),
      registry: registry(),
      execute: true,
    });

    expect(renderRun(result)).not.toContain('briefed');
  });
});
