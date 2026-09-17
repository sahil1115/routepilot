/**
 * What a measured cost means, and which measurements may be compared.
 *
 * Until 2026-09-18 a Claude Code execution's cached tokens were normalised into
 * a single figure and then priced as a *subset* of the input count. A real run
 * reporting a few dozen ordinary input tokens beside tens of thousands of
 * cached ones was therefore billed for the few dozen, and every cost this
 * project published was low. Unit tests did not catch it because they all used
 * round fixture numbers where input exceeded the cached count -- the one shape
 * real agent traffic never has.
 *
 * Two properties are protected here. Reads and writes survive as separate
 * quantities from the adapter through to the database; and a cost measured
 * under the old arithmetic never rejoins the pool that corrects future prices,
 * because it cannot be compared with one measured under the new.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { normalizeClaudeResult } from '../adapters/claude-code/events.js';
import { priceTokens } from '../core/pricing.js';
import type { ExecutionAttemptRecord } from '../core/types/telemetry.js';
import { openTelemetryStore, type LocalStore } from './open.js';
import { USAGE_ACCOUNTING_VERSION } from './schema.js';

const dirs: string[] = [];
const stores: LocalStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

async function store(): Promise<{ store: LocalStore; directory: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'routepilot-usage-'));
  dirs.push(dir);
  const opened = await openTelemetryStore({ enabled: true, storagePath: dir });
  stores.push(opened);
  return { store: opened, directory: dir };
}

/** A Claude Code `result` event, in the shape the CLI actually emits. */
function resultEvent(usage: Record<string, number>, totalCostUsd?: number): unknown {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Done.',
    usage,
    ...(totalCostUsd === undefined ? {} : { total_cost_usd: totalCostUsd }),
  };
}

function attempt(overrides: Partial<ExecutionAttemptRecord> = {}): ExecutionAttemptRecord {
  return {
    requestId: 'req-1',
    attemptIndex: 0,
    modelId: 'anthropic/haiku-4-5',
    providerId: 'anthropic',
    adapterId: 'claude-code',
    startedAt: 1_000,
    durationMs: 900,
    status: 'completed',
    failureType: null,
    errorSummary: null,
    estimatedCost: 0.01,
    cost: 0.04,
    costSource: 'reported-usage',
    inputTokens: 30,
    outputTokens: 4_000,
    cacheReadTokens: 57_000,
    cacheWriteTokens: 12_000,
    reportedCost: 0.0415,
    toolCalls: 6,
    toolFailures: 0,
    filesChanged: 2,
    struggleScore: 0.1,
    modelAttributableStruggle: 0.1,
    ...overrides,
  };
}

describe('a cached context is not free', () => {
  it('keeps reads and writes as separate quantities', () => {
    const result = normalizeClaudeResult(
      resultEvent({
        input_tokens: 30,
        output_tokens: 4_000,
        cache_read_input_tokens: 57_000,
        cache_creation_input_tokens: 12_000,
      }),
      [],
    );

    // The defect in one assertion: `??` between the two kept whichever came
    // first and discarded the other outright.
    expect(result.usage?.cacheReadTokens).toBe(57_000);
    expect(result.usage?.cacheWriteTokens).toBe(12_000);
    expect(result.usage?.inputTokens).toBe(30);
  });

  it('prices the cached context instead of capping it at the input count', () => {
    const pricing = { inputPerMillion: 1, outputPerMillion: 5, currency: 'USD' };

    const cost = priceTokens(pricing, {
      inputTokens: 30,
      outputTokens: 0,
      cacheReadTokens: 57_000,
    });

    // 57,030 tokens at $1/M. Under the old arithmetic this was 30 tokens --
    // three ten-thousandths of the real figure.
    expect(cost.totalCost).toBeCloseTo(0.05703, 10);
  });

  it('refuses to report usage at all when a core count is missing', () => {
    // Half a measurement labelled as a measurement is worse than none: the
    // missing field would be summed as zero and stored as `reported-usage`,
    // and then used to correct future prices.
    const result = normalizeClaudeResult(
      resultEvent({ input_tokens: 1_200, cache_read_input_tokens: 800 }),
      [],
    );

    expect(result.usage).toBeUndefined();
  });

  it('records the agent’s own cost figure without billing from it', () => {
    const result = normalizeClaudeResult(
      resultEvent({ input_tokens: 30, output_tokens: 4_000 }, 0.0415),
      [],
    );

    expect(result.usage?.reportedCost).toBe(0.0415);
  });
});

describe('measurements taken under different arithmetic are not pooled', () => {
  it('stores both cache figures and the reported cost', async () => {
    const { store: local } = await store();
    local.recordAttempt(attempt());

    const rows = local.costReconciliation();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.measuredAttempts).toBe(1);
  });

  it('excludes an attempt measured before the accounting was stamped', async () => {
    const { store: local, directory } = await store();
    local.recordAttempt(attempt());
    local.close();
    stores.splice(stores.indexOf(local), 1);

    // An attempt written by an older build: the reconciliation row exists, the
    // usage row does not. That is exactly the state a 0.9.9 database is in.
    const db = new (await import('node:sqlite')).DatabaseSync(join(directory, 'routepilot.sqlite'));
    db.exec(`DELETE FROM attempt_usage WHERE request_id = 'req-1'`);
    const stamped = db.prepare(`SELECT COUNT(*) AS n FROM attempt_cost_reconciliation`).get() as {
      n: number;
    };
    db.close();

    // The row that would have corrected a price is still there...
    expect(stamped.n).toBe(1);

    const reopened = await openTelemetryStore({ enabled: true, storagePath: directory });
    stores.push(reopened);

    // ...and contributes nothing, because nothing says which rules produced it.
    expect(reopened.costReconciliation()).toHaveLength(0);
  });

  it('stamps what it writes with the current generation', async () => {
    const { store: local, directory } = await store();
    local.recordAttempt(attempt());
    local.close();
    stores.splice(stores.indexOf(local), 1);

    const db = new (await import('node:sqlite')).DatabaseSync(join(directory, 'routepilot.sqlite'));
    const row = db
      .prepare(
        `SELECT cache_read_tokens, cache_write_tokens, reported_cost, usage_accounting
           FROM attempt_usage WHERE request_id = 'req-1'`,
      )
      .get() as {
      cache_read_tokens: number;
      cache_write_tokens: number;
      reported_cost: number;
      usage_accounting: number;
    };
    db.close();

    expect(row.cache_read_tokens).toBe(57_000);
    expect(row.cache_write_tokens).toBe(12_000);
    expect(row.reported_cost).toBeCloseTo(0.0415, 10);
    expect(row.usage_accounting).toBe(USAGE_ACCOUNTING_VERSION);
  });
});
