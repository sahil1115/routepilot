/**
 * The spend ledger on a real SQLite file: what budgets that span runs are held
 * against, so losing or inventing a row here is losing or inventing money.
 */

import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { NullTelemetryStore } from './null-store.js';
import { openTelemetryStore, type LocalStore } from './open.js';

const dirs: string[] = [];
const stores: LocalStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

async function directory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'routepilot-spend-'));
  dirs.push(dir);
  return dir;
}

async function open(dir: string, problems: string[] = []): Promise<LocalStore> {
  const store = await openTelemetryStore({
    enabled: true,
    storagePath: dir,
    onProblem: (message) => problems.push(message),
  });
  stores.push(store);
  return store;
}

const claim = (requestId: string, amount: number, startedAt = 1_000) => ({
  requestId,
  startedAt,
  amount,
  currency: 'USD',
});

describe('claiming and settling', () => {
  it('holds the projection until the run settles, then the real cost', async () => {
    const dir = await directory();
    const store = await open(dir);

    expect(store.reserveSpend(claim('a', 0.5), 0, () => true)).toBe('reserved');
    expect(store.loadSpend(0)).toEqual([
      {
        requestId: 'a',
        startedAt: 1_000,
        settledAt: null,
        amount: 0.5,
        estimatedAmount: 0.5,
        currency: 'USD',
      },
    ]);

    expect(store.settleSpend('a', 0.2, 0.05, 2_000)).toBe(true);
    store.close();

    const reopened = await open(dir);
    expect(reopened.loadSpend(0)?.[0]).toMatchObject({
      settledAt: 2_000,
      amount: 0.2,
      estimatedAmount: 0.05,
    });
  });

  it('shows a second process the first one’s claim, and writes nothing when refused', async () => {
    const dir = await directory();
    const first = await open(dir);
    const second = await open(dir);

    first.reserveSpend(claim('a', 0.75), 0, () => true);
    const result = second.reserveSpend(claim('b', 0.5), 0, (entries) => {
      const held = entries.reduce((sum, entry) => sum + entry.amount, 0);
      return held + 0.5 <= 1;
    });

    expect(result).toBe('refused');
    expect(second.loadSpend(0)).toHaveLength(1);
  });

  it('leaves out anything before the window asked for', async () => {
    const store = await open(await directory());
    store.reserveSpend(claim('old', 1, 10), 0, () => true);
    store.reserveSpend(claim('new', 1, 20), 0, () => true);
    expect(store.loadSpend(15)?.map((entry) => entry.requestId)).toEqual(['new']);
  });

  it('answers "unknown" with telemetry off, never "nothing spent"', () => {
    const store = new NullTelemetryStore();
    expect(store.loadSpend()).toBeNull();
    expect(store.reserveSpend()).toBe('failed');
  });
});

describe('upgrading and sharing the file', () => {
  it('counts runs recorded before the ledger existed', async () => {
    const dir = await directory();
    (await open(dir)).close();

    // Put the file back to how 0.9.10 left it, with one finished run in it.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'routepilot.sqlite'));
    db.exec(`DROP TABLE spend_ledger; PRAGMA user_version = 9;
      INSERT INTO outcomes (request_id, user_cancelled, user_reprompted, user_reverted,
        manual_edit_required, escalation_count, models_used, total_cost, currency,
        total_latency_ms, evidence, model_attributable, recorded_at)
      VALUES ('run-1', 0, 0, 0, 0, 0, '[]', 0.7, 'USD', 400, 0, 0, 5000);
      INSERT INTO attempts (request_id, attempt_index, model_id, provider_id, adapter_id,
        started_at, duration_ms, status, cost, tool_calls, tool_failures, files_changed,
        struggle_score, model_attributable_struggle)
      VALUES ('run-1', 0, 'acme/fast-1', 'acme', 'x', 4600, 200, 'completed', 0.3, 0, 0, 0, 0, 0),
             ('run-1', 1, 'acme/deep-1', 'acme', 'x', 4800, 200, 'completed', 0.4, 0, 0, 0, 0, 0);
      INSERT INTO attempt_cost_reconciliation VALUES
        ('run-1', 0, 'acme/fast-1', 0.3, 'reported-usage'),
        ('run-1', 1, 'acme/deep-1', 0.4, 'estimate');`);
    db.close();

    const store = await open(dir);
    expect(store.loadSpend(0)).toEqual([
      {
        requestId: 'run-1',
        startedAt: 4_600,
        settledAt: 5_000,
        amount: 0.7,
        estimatedAmount: 0.4,
        currency: 'USD',
      },
    ]);
    expect(store.spendByModel(0).map((row) => [row.modelId, row.amount])).toEqual([
      ['acme/deep-1', 0.4],
      ['acme/fast-1', 0.3],
    ]);
  });

  it('never moves a healthy database aside because another run is using it', async () => {
    const dir = await directory();
    const held = await open(dir);
    held.reserveSpend(claim('a', 1), 0, () => true);
    held.close();

    const { DatabaseSync } = await import('node:sqlite');
    const other = new DatabaseSync(join(dir, 'routepilot.sqlite'));
    other.exec('BEGIN EXCLUSIVE');

    const problems: string[] = [];
    const blocked = await open(dir, problems);
    other.exec('ROLLBACK');
    other.close();

    expect(blocked.enabled).toBe(false);
    expect(problems.join(' ')).toMatch(/locked/);
    expect((await readdir(dir)).filter((name) => name.includes('corrupt'))).toEqual([]);
    expect((await open(dir)).loadSpend(0)).toHaveLength(1);
  });
});
