/**
 * What an attempt actually cost, and what it is actually evidence of.
 *
 * Four defects, all of the same shape: a value was *re-derived* at the point of
 * recording instead of being carried from whoever computed it, and the two
 * quietly disagreed.
 *
 * 1. The registry re-runs the agent on provider, environment, tool and flaky
 *    failures. Only the final result was forwarded, so a retried attempt was
 *    billed for its last execution and the earlier tokens vanished.
 * 2. `costSource` had two values, so a partial total had to claim to be either
 *    a measurement or an estimate. It claimed measurement, and cost calibration
 *    reconciles exactly those rows.
 * 3. `escalationCount` counted escalation *decisions* — including `retry`,
 *    `stop` and `ask-user` — while the admission gates read the runner's count
 *    of attempts that actually came from an escalation.
 * 4. `modelAttributable` was recomputed from the attempts rather than taken
 *    from the score, so an `ENVIRONMENT_FAILURE` — which is by definition not
 *    the model's fault — was stored as attributable, in the column migration 2
 *    indexes "for learning queries".
 */

import { describe, expect, it } from 'vitest';

import { AgentRegistry } from '../adapters/registry.js';
import { RegistryExecutor } from '../adapters/executor.js';
import { FakeAgentAdapter } from '../adapters/fake/adapter.js';
import { OutcomeRecorder, emptyOutcome } from '../core/outcome/outcome-recorder.js';
import { ModelRegistry } from '../core/registry/model-registry.js';
import { RoutingEngine } from '../core/routing/routing-engine.js';
import { TaskRunner } from '../core/run/task-runner.js';
import { steppingClock } from '../test-support/e2e-fixtures.js';
import type {
  ExecutionAttemptRecord,
  OutcomeRecord,
  RoutingRecord,
  TelemetryStore,
} from '../core/types/telemetry.js';
import type { AttributionReport } from '../core/types/execution.js';
import type { RunAttempt, RunResult } from '../core/types/run.js';
import { cheapModel, featuresFor, mediumModel, policy } from '../test-support/routing-fixtures.js';
import { recordRun } from './recorder.js';

const TASK = 'Rename this variable.';

/** Nothing was compared. These tests are about accounting, not attribution. */
function noAttribution(): AttributionReport {
  return {
    baselineObserved: false,
    comparisons: [],
    newRegression: false,
    preexistingOnly: false,
    unknownAttribution: false,
    acceptanceFailed: false,
  };
}
const MODELS = [cheapModel(), mediumModel()];

/** A store that keeps what it was handed, so the records can be inspected. */
function captureStore() {
  const attempts: ExecutionAttemptRecord[] = [];
  const outcomes: OutcomeRecord[] = [];
  const routing: RoutingRecord[] = [];

  const store: TelemetryStore = {
    enabled: true,
    recordRequest: () => undefined,
    recordRouting: (record) => routing.push(record),
    recordAttempt: (record) => attempts.push(record),
    recordEvents: () => undefined,
    recordEscalation: () => undefined,
    recordOutcome: (record) => outcomes.push(record),
    recordUserSignal: () => undefined,
    statistics: () => ({}) as ReturnType<TelemetryStore['statistics']>,
    recentOutcomes: () => [],
    recentRouting: () => [],
    costReconciliation: () => [],
    close: () => undefined,
  };

  return { store, attempts, outcomes, routing };
}

function runAttempt(overrides: Partial<RunAttempt> = {}): RunAttempt {
  return {
    index: 0,
    modelId: cheapModel().id,
    tier: 'cheap',
    succeeded: true,
    failureType: null,
    failureReason: null,
    adapterErrorSummary: null,
    estimatedCost: 0.01,
    cost: 0.02,
    usage: { inputTokens: 100, outputTokens: 10 },
    usageComplete: true,
    attemptAttribution: noAttribution(),
    taskAttribution: noAttribution(),
    acceptanceResults: [],
    durationMs: 10,
    changedFiles: [],
    failedChecks: [],
    viaEscalation: false,
    handoff: null,
    adapterId: 'fake',
    toolCalls: 0,
    toolFailures: 0,
    struggleScore: 0,
    modelAttributableStruggle: 0,
    ...overrides,
  };
}

function record(run: Partial<RunResult> & { attempts: readonly RunAttempt[] }) {
  const captured = captureStore();
  const decision = new RoutingEngine(new ModelRegistry(MODELS)).route({
    features: featuresFor(TASK),
    policy: policy(),
  });
  const signals = emptyOutcome('accounting', { modelsUsed: [cheapModel().id] });

  recordRun({
    store: captured.store,
    requestId: 'accounting',
    prompt: TASK,
    workspaceRoot: '/workspace',
    features: featuresFor(TASK),
    run: {
      requestId: 'accounting',
      outcome: 'succeeded',
      decision,
      escalations: [],
      finalModelId: cheapModel().id,
      totalCost: 0.02,
      overspend: null,
      score: new OutcomeRecorder().score(signals),
      signals,
      question: null,
      reason: 'recorded',
      taskAttribution: noAttribution(),
      attributable: { outcome: signals, score: new OutcomeRecorder().score(signals) },
      learning: null,
      baselineMode: 'observe',
      ...run,
    },
  });

  return captured;
}

describe('the audit records the decision that was made', () => {
  it('takes budgetExceeded from the decision, not from exclusion text', () => {
    // The flag was rebuilt by searching every exclusion reason for the word
    // "budget". Those describe candidates that were hard-excluded, so a
    // selection that knowingly went over budget -- the `allow-fallback` case,
    // the only one that can -- was stored as within budget. An audit that
    // disagrees with the run it audits is worse than no audit: it is the field
    // a reader would consult to find exactly this.
    const decision = new RoutingEngine(new ModelRegistry(MODELS)).route({
      features: featuresFor(TASK),
      policy: policy(),
    });

    const captured = record({
      attempts: [runAttempt()],
      decision: { ...decision, budgetExceeded: true, excluded: [] },
    });

    expect(captured.routing[0]?.budgetExceeded).toBe(true);
  });

  it('records a decision within budget as within budget', () => {
    const captured = record({ attempts: [runAttempt()] });
    expect(captured.routing[0]?.budgetExceeded).toBe(false);
  });
});

describe('an attempt is billed for every execution it paid for', () => {
  it('carries usage from the retried execution, not just the last', async () => {
    // The registry retries a PROVIDER_FAILURE, so the agent runs twice. The
    // scripted failure reports no usage and the success does — the ordinary
    // real shape, and the one that makes the total a floor rather than a
    // measurement.
    const registry = new AgentRegistry();
    registry.register(
      new FakeAgentAdapter({
        script: {
          failuresBeforeSuccess: 1,
          result: {
            status: 'completed',
            changedFiles: ['src/a.ts'],
            usage: { inputTokens: 1_000, outputTokens: 100 },
          },
        },
      }),
    );

    const outcome = await new RegistryExecutor(registry).execute(
      {
        requestId: 'retry-usage',
        prompt: TASK,
        workspaceRoot: '/workspace',
        taskType: 'refactoring',
        requiredCapabilities: {},
        estimatedContextTokens: 1_000,
      },
      cheapModel(),
    );

    expect(outcome.adapterAttempts).toBe(2);
    expect(outcome.usage?.executions).toBe(2);
    // One of the two reported: the total is real but incomplete.
    expect(outcome.usage?.reported).toBe(1);
    expect(outcome.usage?.totals).toEqual({ inputTokens: 1_000, outputTokens: 100 });
  });

  it('sums cache reads and writes separately across executions', async () => {
    // Two executions that both report. Reads and writes are billed at
    // different rates, so pooling them into one figure -- which is what the
    // adapter used to do before this was split -- makes the total wrong in a
    // direction nothing can recover.
    const registry = new AgentRegistry();
    registry.register(
      new FakeAgentAdapter({
        script: {
          failuresBeforeSuccess: 1,
          failureUsage: { inputTokens: 40, outputTokens: 5, cacheReadTokens: 1_000 },
          result: {
            status: 'completed',
            changedFiles: ['src/a.ts'],
            usage: {
              inputTokens: 60,
              outputTokens: 95,
              cacheReadTokens: 9_000,
              cacheWriteTokens: 2_000,
            },
          },
        },
      }),
    );

    const outcome = await new RegistryExecutor(registry).execute(
      {
        requestId: 'retry-cache',
        prompt: TASK,
        workspaceRoot: '/workspace',
        taskType: 'refactoring',
        requiredCapabilities: {},
        estimatedContextTokens: 1_000,
      },
      cheapModel(),
    );

    expect(outcome.usage?.reported).toBe(2);
    expect(outcome.usage?.totals).toEqual({
      inputTokens: 100,
      outputTokens: 100,
      cacheReadTokens: 10_000,
      cacheWriteTokens: 2_000,
    });
  });

  it('never counts an unreported execution as zero tokens', async () => {
    // A free call is a claim, not a default. An adapter that reports nothing
    // leaves the total null so the estimate is used instead.
    const registry = new AgentRegistry();
    registry.register(new FakeAgentAdapter());

    const outcome = await new RegistryExecutor(registry).execute(
      {
        requestId: 'no-usage',
        prompt: TASK,
        workspaceRoot: '/workspace',
        taskType: 'refactoring',
        requiredCapabilities: {},
        estimatedContextTokens: 1_000,
      },
      cheapModel(),
    );

    expect(outcome.usage?.reported).toBe(0);
    expect(outcome.usage?.totals).toBeNull();
  });
});

describe('a partial total does not claim to be a measurement', () => {
  it('labels it partial-usage, which reconciliation excludes', () => {
    const { attempts } = record({ attempts: [runAttempt({ usageComplete: false })] });

    // `costReconciliation` selects `cost_source = 'reported-usage'`, so this
    // value keeps a floor out of cost calibration rather than widening it.
    expect(attempts[0]?.costSource).toBe('partial-usage');
  });

  it('still labels a complete total as reported, and none as an estimate', () => {
    expect(record({ attempts: [runAttempt()] }).attempts[0]?.costSource).toBe('reported-usage');

    expect(
      record({ attempts: [runAttempt({ usage: null, usageComplete: null })] }).attempts[0]
        ?.costSource,
    ).toBe('estimate');
  });
});

describe('the outcome record carries the runner’s own figures', () => {
  it('counts escalated attempts, not escalation decisions', () => {
    // A retried single-model run records `retry` and `stop` decisions. Counting
    // those made it look like a two-escalation chain, which is exactly what the
    // learning gates refuse.
    const { outcomes } = record({
      attempts: [runAttempt(), runAttempt({ index: 1 })],
      escalations: [
        {
          action: 'retry',
          fromModelId: cheapModel().id,
          toModelId: cheapModel().id,
          failureType: 'TOOL_FAILURE',
          reason: 'r',
          modelAttributable: false,
          limitReached: null,
        },
        {
          action: 'stop',
          fromModelId: cheapModel().id,
          toModelId: null,
          failureType: 'TOOL_FAILURE',
          reason: 's',
          modelAttributable: false,
          limitReached: 'retries',
        },
      ],
    });

    expect(outcomes[0]?.escalationCount).toBe(0);
  });

  it('records distinct models, so two attempts on one are not two models', () => {
    const { outcomes } = record({
      attempts: [runAttempt(), runAttempt({ index: 1 })],
    });

    expect(outcomes[0]?.modelsUsed).toEqual([cheapModel().id]);
  });

  it('takes attribution from the score rather than re-deriving it', () => {
    // An environment failure is explicitly not model-attributable. Recomputing
    // "some attempt failed with a failure type" stored it as though it were.
    const captured = captureStore();
    const decision = new RoutingEngine(new ModelRegistry(MODELS)).route({
      features: featuresFor(TASK),
      policy: policy(),
    });
    const signals = emptyOutcome('accounting', {
      modelsUsed: [cheapModel().id],
      testsPassed: false,
      failureType: 'ENVIRONMENT_FAILURE',
    });
    const score = new OutcomeRecorder().score(signals);

    recordRun({
      store: captured.store,
      requestId: 'accounting',
      prompt: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      run: {
        requestId: 'accounting',
        outcome: 'failed',
        decision,
        overspend: null,
        attempts: [runAttempt({ succeeded: false, failureType: 'ENVIRONMENT_FAILURE' })],
        escalations: [],
        finalModelId: cheapModel().id,
        totalCost: 0.02,
        score,
        signals,
        question: null,
        reason: 'the environment failed',
        taskAttribution: noAttribution(),
        attributable: { outcome: signals, score },
        learning: null,
        baselineMode: 'observe',
      },
    });

    expect(score.modelAttributable).toBe(false);
    expect(captured.outcomes[0]?.modelAttributable).toBe(false);
  });
});

describe('an execution that reported nothing still cost something', () => {
  /** An adapter that fails once without usage, then succeeds reporting it. */
  async function retried() {
    const registry = new AgentRegistry();
    registry.register(
      new FakeAgentAdapter({
        script: {
          failuresBeforeSuccess: 1,
          result: {
            status: 'completed',
            changedFiles: ['src/a.ts'],
            usage: { inputTokens: 1_000, outputTokens: 100 },
          },
        },
      }),
    );

    return new RegistryExecutor(registry).execute(
      {
        requestId: 'partial-cost',
        prompt: TASK,
        workspaceRoot: '/workspace',
        taskType: 'refactoring',
        requiredCapabilities: {},
        estimatedContextTokens: 1_000,
      },
      cheapModel(),
    );
  }

  it('reserves an estimate for it, so the budget is not enforced on an undercount', async () => {
    // Two executions, one of which said nothing. Pricing only what was reported
    // billed the attempt as though the first had never run -- and the request
    // budget is enforced against that total, so the cap bounded an undercount.
    const outcome = await retried();

    expect(outcome.usage?.executions).toBe(2);
    expect(outcome.usage?.reported).toBe(1);

    // The unreported execution is estimated, never assumed free. Its tokens are
    // unknown, which is exactly why the total is labelled `partial-usage` and
    // kept out of cost reconciliation.
    const models = new ModelRegistry(MODELS);
    const runner = new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor: { execute: () => Promise.resolve(outcome) },
      clock: steppingClock(),
    });

    const run = await runner.run({
      requestId: 'partial-cost',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    const attempt = run.attempts[0];
    expect(attempt?.usageComplete).toBe(false);
    // Strictly more than the measured half alone.
    expect(attempt?.cost).toBeGreaterThan(0);
    expect(attempt?.cost).toBeGreaterThan(attempt?.estimatedCost ?? 0);
  });
});
