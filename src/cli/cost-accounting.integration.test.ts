/**
 * What a run costs, from a spawned process to a row on disk.
 *
 * Every other test of the cost path stops at a seam. Adapter tests check that a
 * transcript normalises; pricing tests check arithmetic; telemetry tests check
 * that a record round-trips. The defect this file exists for lived in the
 * *composition* of those three: normalisation kept one cache figure, pricing
 * treated it as a subset of the input count, and each unit test passed against
 * fixture numbers where input happened to exceed the cache. Real agent traffic
 * is the other way round by three orders of magnitude.
 *
 * So this drives the production `runTask` with a real `ClaudeCodeAdapter`
 * spawning a real process, against a real SQLite store, and asks the question
 * a user would: did we bill what the tokens actually cost, and can we read it
 * back afterwards.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ClaudeCodeAdapter } from '../adapters/claude-code/adapter.js';
import { AgentRegistry } from '../adapters/registry.js';
import { parseConfig } from '../config/schema.js';
import { TaskClassifier } from '../core/analysis/task-classifier.js';
import { NOT_ASSESSED } from '../core/calibration/gate.js';
import { stageTimings } from '../core/perf/timings.js';
import { priceModelTokens } from '../core/pricing.js';
import { ModelRegistry } from '../core/registry/model-registry.js';
import { RoutingEngine } from '../core/routing/routing-engine.js';
import type { ModelSpec } from '../core/types/model.js';
import { openTelemetryStore, type LocalStore } from '../telemetry/open.js';
import { USAGE_ACCOUNTING_VERSION } from '../telemetry/schema.js';
import { cheapModel, featuresFor, policy } from '../test-support/routing-fixtures.js';
import { createStubCommand, type StubCli } from '../test-support/stub-cli.js';
import type { RouteResult } from './route.js';
import { runTask } from './run.js';

const TASK = 'Rename this variable.';

/**
 * Usage in the proportions a real agent reports.
 *
 * Observed on this project's own verification runs: tens of thousands of cached
 * context tokens against a two-figure ordinary input count. The old arithmetic
 * billed 40 tokens here instead of 69,040.
 */
const USAGE = {
  input_tokens: 40,
  output_tokens: 4_800,
  cache_read_input_tokens: 57_000,
  cache_creation_input_tokens: 12_000,
};

/** What the CLI would say this run cost. Close to, but not identical with, ours. */
const REPORTED_COST_USD = 0.0271;

const dirs: string[] = [];
const stores: LocalStore[] = [];
const clis: StubCli[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const cli of clis.splice(0)) await cli.cleanup?.();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

/** A transcript that edits a file and then reports usage like the real CLI. */
function transcript(): string[] {
  return [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'test-model' }),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'tu_1', name: 'Edit', input: { file_path: 'a.ts' } }],
      },
    }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', is_error: false }] },
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done.',
      session_id: 'abc',
      usage: USAGE,
      total_cost_usd: REPORTED_COST_USD,
    }),
  ];
}

function model(): ModelSpec {
  // Rates chosen so that each quantity is distinguishable in the total: a
  // single wrong term cannot be hidden by another. The provider is the one the
  // Claude Code adapter serves, because selection now refuses a model the
  // adapter cannot reach.
  return cheapModel({
    id: 'anthropic/fast-1',
    providerId: 'anthropic',
    pricing: {
      inputPerMillion: 1,
      outputPerMillion: 5,
      cachedInputPerMillion: 0.1,
      cacheWritePerMillion: 1.25,
      currency: 'USD',
    },
  });
}

function routeResult(models: readonly ModelSpec[]): RouteResult {
  const decision = new RoutingEngine(new ModelRegistry([...models])).route({
    features: featuresFor(TASK),
    policy: policy(),
  });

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

async function execute() {
  const models = [model()];
  const workspace = await mkdtemp(join(tmpdir(), 'routepilot-cost-ws-'));
  const storage = await mkdtemp(join(tmpdir(), 'routepilot-cost-db-'));
  dirs.push(workspace, storage);

  const cli = await createStubCommand({ stdout: transcript() });
  clis.push(cli);

  const registry = new AgentRegistry();
  registry.register(new ClaudeCodeAdapter({ command: cli.command, commandArgs: cli.commandArgs }));

  const store = await openTelemetryStore({ enabled: true, storagePath: storage });
  stores.push(store);

  const result = await runTask({
    config: parseConfig({
      version: 1,
      providers: [
        {
          id: 'anthropic',
          displayName: 'Anthropic',
          kind: 'cloud',
          auth: { kind: 'apiKey', envVar: 'ANTHROPIC_API_KEY' },
        },
      ],
      models,
    }),
    workspaceRoot: workspace,
    task: TASK,
    // Empty, so a developer running this from inside a coding-agent session
    // does not trip the nested-session guard.
    env: {},
    route: routeResult(models),
    registry,
    execute: true,
    store,
  });

  return { result, store, storage, model: models[0] as ModelSpec };
}

describe('a run is billed for the tokens it actually used', () => {
  it('prices the cached context through the whole production path', async () => {
    const { result, model: spec } = await execute();

    const attempt = result.run?.attempts[0];
    const expected = priceModelTokens(spec, {
      inputTokens: USAGE.input_tokens,
      outputTokens: USAGE.output_tokens,
      cacheReadTokens: USAGE.cache_read_input_tokens,
      cacheWriteTokens: USAGE.cache_creation_input_tokens,
    }).totalCost;

    expect(attempt?.cost).toBeCloseTo(expected, 10);

    // The regression, stated as the user would feel it. Under the old
    // arithmetic this attempt cost $0.024 of output plus 40 input tokens; the
    // 69,000 cached tokens were free. The cached context is now most of a cent
    // on its own, and the difference is not a rounding matter.
    const withoutCache = priceModelTokens(spec, {
      inputTokens: USAGE.input_tokens,
      outputTokens: USAGE.output_tokens,
    }).totalCost;
    expect(attempt?.cost).toBeGreaterThan(withoutCache * 1.2);
  });

  it('agrees with the figure the agent reported for itself', async () => {
    const { result } = await execute();

    const attempt = result.run?.attempts[0];
    const reported = attempt?.usage?.reportedCost;

    // The cross-check the real-run harness now performs. Two independent
    // arithmetics on the same execution: they should land within the same
    // order of magnitude, and under the old code they did not.
    expect(reported).toBeCloseTo(REPORTED_COST_USD, 10);
    expect((attempt?.cost ?? 0) / REPORTED_COST_USD).toBeGreaterThan(0.5);
    expect((attempt?.cost ?? 0) / REPORTED_COST_USD).toBeLessThan(2);
  });

  it('keeps both cache figures readable after the database is reopened', async () => {
    const { storage } = await execute();

    for (const store of stores.splice(0)) store.close();

    const db = new (await import('node:sqlite')).DatabaseSync(join(storage, 'routepilot.sqlite'));
    const row = db
      .prepare(
        `SELECT cache_read_tokens, cache_write_tokens, reported_cost, usage_accounting
           FROM attempt_usage`,
      )
      .get() as {
      cache_read_tokens: number;
      cache_write_tokens: number;
      reported_cost: number;
      usage_accounting: number;
    };
    db.close();

    expect(row.cache_read_tokens).toBe(USAGE.cache_read_input_tokens);
    expect(row.cache_write_tokens).toBe(USAGE.cache_creation_input_tokens);
    expect(row.reported_cost).toBeCloseTo(REPORTED_COST_USD, 10);
    expect(row.usage_accounting).toBe(USAGE_ACCOUNTING_VERSION);
  });

  it('offers the measurement to cost correction, stamped with its generation', async () => {
    const { store } = await execute();

    const rows = store.costReconciliation();

    expect(rows).toHaveLength(1);
    expect(rows[0]?.modelId).toBe(model().id);
    expect(rows[0]?.measuredAttempts).toBe(1);
  });
});
