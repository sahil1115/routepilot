/**
 * Session, daily and monthly budgets, from the command line to the database.
 *
 * Until 0.9.11 these limits were validated, displayed and applied to nothing.
 * Each piece being right on its own would not have caught that, so this drives
 * the real `run(argv)` against a real store and a real spawned agent process.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SpendAssessment } from '../core/budget/period-budgets.js';
import type { RoutingDecision } from '../core/types/routing.js';
import type { RunResult } from '../core/types/run.js';
import { openTelemetryStore } from '../telemetry/open.js';
import { invokeCli } from '../test-support/cli-harness.js';
import { makeConfigDocument } from '../test-support/fixtures.js';
import { createStubCommand, type StubCli } from '../test-support/stub-cli.js';
import { EXIT_ERROR, EXIT_NO_MODEL, EXIT_OK, EXIT_UNVERIFIED, EXIT_USAGE } from './exit-codes.js';

const TASK = 'rename a variable';
/** What the stub agent's reported tokens cost at the fixture's prices. */
const RUN_COST = (100_000 * 1 + 20_000 * 5) / 1_000_000;

let dir: string;
let agent: StubCli;

beforeEach(async () => {
  // These tests start only a stub, so the guard against nesting inside a real
  // agent session must not depend on where the suite happens to be run.
  vi.stubEnv('CLAUDECODE', '');
  dir = await mkdtemp(join(tmpdir(), 'routepilot-period-'));
  await writeFile(join(dir, 'index.ts'), 'export const x = 1;\n', 'utf8');
  // Its own repository, so observing the workspace reads this directory. Without
  // one, git looks upwards, and on a machine whose home directory is a
  // repository it would scan all of that instead.
  await promisify(execFile)('git', ['init', '--quiet'], { cwd: dir });
  agent = await createStubCommand({
    recordArgsTo: join(dir, 'started.json'),
    stdout: [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'stub' }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done.',
        usage: { input_tokens: 100_000, output_tokens: 20_000 },
      }),
    ],
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await agent.cleanup();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function model(name: string, price: number, skill: number) {
  return {
    id: `anthropic/${name}`,
    providerId: 'anthropic',
    modelId: name,
    displayName: name,
    tier: 'cheap',
    contextWindow: 200_000,
    pricing: { inputPerMillion: price, outputPerMillion: price * 5 },
    latency: { firstTokenSeconds: 0.5, outputTokensPerSecond: 100 },
    capabilities: {
      toolUse: true,
      agenticExecution: true,
      streaming: true,
      structuredOutput: true,
    },
    priors: { skills: { codeEditing: skill, codeGeneration: skill, reasoning: skill } },
  };
}

async function configure(
  budgets: Record<string, unknown>,
  options: { models?: ReturnType<typeof model>[]; telemetry?: boolean } = {},
): Promise<void> {
  await writeFile(
    join(dir, 'routepilot.config.json'),
    JSON.stringify(
      makeConfigDocument({
        providers: [
          { id: 'anthropic', displayName: 'Stub', kind: 'local', auth: { kind: 'none' } },
        ],
        models: options.models ?? [model('paid', 1, 0.95)],
        routing: { minimumSuccessProbability: 0.5, maxLatencySeconds: 1800 },
        budgets,
        agents: {
          'claude-code': { command: agent.command, commandArgs: agent.commandArgs },
        },
        telemetry: { enabled: options.telemetry ?? true, storagePath: join(dir, 'store') },
      }),
    ),
    'utf8',
  );
}

const cli = (...argv: string[]) => invokeCli(...argv, '--root', dir);
const execute = (...extra: string[]) =>
  cli('run', TASK, '--execute', '--adapter', 'claude-code', ...extra);

/**
 * Whether the agent was given the task.
 *
 * Not merely whether the stub ran: RoutePilot asks an adapter for its version
 * before deciding anything, and a refused run has done that much.
 */
async function agentStarted(): Promise<boolean> {
  const received = await readFile(join(dir, 'started.json'), 'utf8').catch(() => '');
  return received.includes(TASK);
}

/** Put spending in the ledger as though an earlier run had finished. */
async function alreadySpent(amount: number, settle = true): Promise<void> {
  const store = await openTelemetryStore({ enabled: true, storagePath: join(dir, 'store') });
  const now = Date.now();
  store.reserveSpend(
    { requestId: 'earlier', startedAt: now, amount, currency: 'USD' },
    0,
    () => true,
  );
  if (settle) store.settleSpend('earlier', amount, 0, now);
  store.close();
}

describe('a day’s budget limits the day, not one run', () => {
  it('records what each run really cost and refuses the one that no longer fits', async () => {
    await configure({ daily: RUN_COST + 0.0001, onExceeded: 'ask' });

    const first = await execute();
    expect(first.code).toBe(EXIT_UNVERIFIED);

    const spend = await cli('spend', '--json');
    const report = JSON.parse(spend.stdout) as { spending: SpendAssessment };
    const daily = report.spending.periods.find((period) => period.scope === 'daily');
    expect(daily?.spent).toBeCloseTo(RUN_COST, 10);
    expect(report.spending).toMatchObject({ unsettledRuns: 0, estimatedThisMonth: 0 });

    await rm(join(dir, 'started.json'));
    const second = await execute();

    expect(second.code).toBe(EXIT_NO_MODEL);
    expect(second.stdout).toContain('left in the daily budget');
    expect(second.stdout).toMatch(/resets at \d{4}-\d{2}-\d{2} 00:00/);
    expect(await agentStarted()).toBe(false);
  });

  it.each(['session', 'monthly'] as const)('holds a %s budget the same way', async (scope) => {
    await configure({ [scope]: 1, onExceeded: 'stop' });
    await alreadySpent(1);

    const result = await execute();
    expect(result.code).toBe(EXIT_NO_MODEL);
    expect(result.stdout).toContain(`The ${scope} budget is what stopped this`);
    expect(await agentStarted()).toBe(false);
  });

  it('counts a run that was killed before it could report its cost', async () => {
    await configure({ daily: 1 });
    await alreadySpent(1, false);

    expect((await execute()).code).toBe(EXIT_NO_MODEL);
    expect((await cli('spend')).stdout).toContain('1 run still going or interrupted');
  });

  it('is not raised by --budget, which is about one request', async () => {
    await configure({ request: 0.5, daily: 1 });
    await alreadySpent(1);
    expect((await execute('--budget', '50')).code).toBe(EXIT_NO_MODEL);
    expect(await agentStarted()).toBe(false);
  });
});

describe('running low changes the route before it stops the work', () => {
  it('moves to a model that still fits', async () => {
    const models = [model('paid', 5, 0.97), model('free', 0, 0.6)];
    await configure({ daily: 5 }, { models });

    const decide = async (): Promise<RoutingDecision> =>
      (
        JSON.parse((await cli('route', TASK, '--json', '--min-success', '0.5')).stdout) as {
          decision: RoutingDecision;
        }
      ).decision;

    const before = await decide();
    expect(before.evaluations.every((entry) => entry.withinBudget)).toBe(true);

    await alreadySpent(5);
    const after = await decide();
    expect(after.selectedModelId).toBe('anthropic/free');
    expect(after.policy).toMatchObject({ requestBudget: 0, budgetScope: 'daily' });

    // A day whose budget is gone still has room for work that costs nothing.
    expect((await execute()).code).toBe(EXIT_UNVERIFIED);
    expect(await agentStarted()).toBe(true);

    // But not for what that work might escalate to: the first attempt fails and
    // the paid model, though configured and stronger, is never started.
    const failed = await execute('--force-escalation', 'model-weakness', '--json');
    const { run } = JSON.parse(failed.stdout) as { run: RunResult };
    expect(run.attempts.map((attempt) => attempt.modelId)).toEqual(['anthropic/free']);
    expect(run).toMatchObject({ outcome: 'stopped', totalCost: 0 });
  });
});

describe('budgets.onExceeded decides what happens past a period limit', () => {
  const pinned = ['--model', 'anthropic/paid'];

  it('"ask" refuses until --allow-over-budget, and then says so', async () => {
    await configure({ daily: 1, onExceeded: 'ask' });
    await alreadySpent(1);

    const refused = await execute(...pinned);
    expect(refused.code).toBe(EXIT_NO_MODEL);
    expect(refused.stdout).toContain('--allow-over-budget');
    expect(await agentStarted()).toBe(false);

    const allowed = await execute(...pinned, '--allow-over-budget');
    expect(allowed.code).toBe(EXIT_UNVERIFIED);
    expect(allowed.stdout).toContain('0.0000 USD left in the daily budget');
    expect(await agentStarted()).toBe(true);
  });

  it('"stop" cannot be talked past', async () => {
    await configure({ daily: 1, onExceeded: 'stop' });
    await alreadySpent(1);
    expect((await execute(...pinned, '--allow-over-budget')).code).toBe(EXIT_NO_MODEL);
    expect(await agentStarted()).toBe(false);
  });

  it('"allow-fallback" runs, and the overspend is on the record', async () => {
    await configure({ daily: 1, onExceeded: 'allow-fallback' });
    await alreadySpent(1);
    const result = await execute();
    expect(result.code).toBe(EXIT_UNVERIFIED);
    expect(result.stdout).toContain('budgets.onExceeded is "allow-fallback"');
  });
});

describe('when spending cannot be read', () => {
  it('refuses under "stop", because a hard limit cannot be kept blind', async () => {
    await configure({ daily: 1, onExceeded: 'stop' }, { telemetry: false });
    const result = await execute();
    expect(result.code).toBe(EXIT_ERROR);
    expect(result.stdout).toContain('spending unknown');
    expect(await agentStarted()).toBe(false);
  });

  it('runs under "ask", and says what it could not check', async () => {
    await configure({ daily: 1, onExceeded: 'ask' }, { telemetry: false });
    const result = await execute();
    expect(result.code).toBe(EXIT_UNVERIFIED);
    expect(result.stderr).toContain('budgets cannot be applied');
  });

  it('says nothing when there is no such budget to keep', async () => {
    await configure({ request: 1, onExceeded: 'stop' }, { telemetry: false });
    const result = await execute();
    expect(result.code).toBe(EXIT_UNVERIFIED);
    expect(result.stderr).not.toContain('budgets cannot be applied');
  });
});

describe('routepilot spend', () => {
  it('reports every period, and that nothing is limited when nothing is', async () => {
    await configure({});
    const result = await cli('spend');
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toMatch(/session +0\.0000 USD +none set/);
    expect(result.stdout).toContain('No session, daily or monthly budget is configured');
  });

  it('breaks the month down by model', async () => {
    await configure({ monthly: 100 });
    await execute();
    const result = await cli('spend');
    expect(result.stdout).toMatch(/anthropic\/paid +1 +0\.2000 USD/);
  });

  it('counts a dev-harness run, which records nothing else but costs the same', async () => {
    await configure({ daily: 10 });
    await execute('--force-escalation', 'tool-failure');
    const report = JSON.parse((await cli('spend', '--json')).stdout) as {
      spending: SpendAssessment;
    };
    expect(report.spending.periods.find((p) => p.scope === 'daily')?.spent).toBeCloseTo(0.2, 10);
  });

  it('does not call unreadable spending zero', async () => {
    await configure({ daily: 1 }, { telemetry: false });
    expect((await cli('spend')).stdout).toContain('Spending is unknown');
  });

  it('still rejects a flag that only makes sense when executing', async () => {
    await configure({ daily: 1 });
    expect((await cli('run', TASK, '--allow-over-budget')).code).toBe(EXIT_USAGE);
  });
});
