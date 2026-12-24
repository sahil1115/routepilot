/**
 * Ctrl-C during `run --execute`, from the interruption to what is left behind.
 *
 * The agent is a real process that edits the workspace and then hangs.
 */

import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invokeCli } from '../test-support/cli-harness.js';
import { makeConfigDocument } from '../test-support/fixtures.js';
import { createStubCommand, type StubCli } from '../test-support/stub-cli.js';
import { EXIT_CANCELLED, EXIT_OK } from './exit-codes.js';
import { run, type CliIO } from './main.js';

const exec = promisify(execFile);
let dir: string;
let agent: StubCli;

beforeEach(async () => {
  vi.stubEnv('CLAUDECODE', '');
  dir = await mkdtemp(join(tmpdir(), 'routepilot-cancel-'));
  const git = (...args: string[]) => exec('git', args, { cwd: dir });
  await git('init', '--quiet');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  await git('config', 'core.autocrlf', 'false');
  await writeFile(join(dir, 'index.ts'), 'export const x = 1;\n');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'initial');

  agent = await createStubCommand({
    writeFiles: { 'index.ts': 'half finished\n', 'scratch.ts': 'junk\n' },
    stdout: [JSON.stringify({ type: 'system', subtype: 'init', model: 'stub' })],
    hang: true,
  });
  await writeFile(join(dir, '.git', 'info', 'exclude'), 'routepilot.config.json\nstore/\n');
  await writeFile(
    join(dir, 'routepilot.config.json'),
    JSON.stringify(
      makeConfigDocument({
        providers: [
          { id: 'anthropic', displayName: 'Stub', kind: 'local', auth: { kind: 'none' } },
        ],
        models: [
          {
            id: 'anthropic/stub',
            providerId: 'anthropic',
            modelId: 'stub',
            displayName: 'stub',
            tier: 'cheap',
            contextWindow: 200_000,
            pricing: { inputPerMillion: 1, outputPerMillion: 5 },
            latency: { firstTokenSeconds: 0.5, outputTokensPerSecond: 100 },
            capabilities: {
              toolUse: true,
              agenticExecution: true,
              streaming: true,
              structuredOutput: true,
            },
            priors: { skills: { codeEditing: 0.95, codeGeneration: 0.95, reasoning: 0.95 } },
          },
        ],
        routing: { minimumSuccessProbability: 0.5, maxLatencySeconds: 1800 },
        budgets: { daily: 100, onExceeded: 'ask' },
        agents: { 'claude-code': { command: agent.command, commandArgs: agent.commandArgs } },
        telemetry: { enabled: true, storagePath: join(dir, 'store') },
      }),
    ),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await agent.cleanup();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('Ctrl-C during a run', () => {
  it('stops the agent, settles the budget and leaves the edits undoable', async () => {
    const out: string[] = [];
    const err: string[] = [];
    let released = false;
    const io: CliIO = {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      onInterrupt: (handler) => {
        // Interrupt as soon as the agent has edited something.
        const timer = setInterval(() => {
          void access(join(dir, 'scratch.ts')).then(
            () => {
              clearInterval(timer);
              handler();
            },
            () => undefined,
          );
        }, 25);
        return () => {
          released = true;
          clearInterval(timer);
        };
      },
    };

    const args = ['run', 'fix the bug', '--execute', '--adapter', 'claude-code', '--root', dir];
    const code = await run(args, io);

    expect(code).toBe(EXIT_CANCELLED);
    expect(released).toBe(true);
    expect(err.join('\n')).toContain('Stopping the agent');
    expect(out.join('\n')).toMatch(/status:\s+cancelled/);
    expect(out.join('\n')).toContain('routepilot undo puts back the 2 files this run changed');

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'store', 'routepilot.sqlite'));
    const claims = db.prepare('SELECT * FROM spend_ledger').all();
    const outcomes = db.prepare('SELECT user_cancelled FROM outcomes').all();
    db.close();
    expect(claims).toHaveLength(1);
    expect(claims[0]?.['settled_at']).toEqual(expect.any(Number));
    expect(outcomes).toEqual([{ user_cancelled: 1 }]);

    expect((await invokeCli('undo', '--root', dir)).code).toBe(EXIT_OK);
    expect(await readFile(join(dir, 'index.ts'), 'utf8')).toBe('export const x = 1;\n');
    await expect(access(join(dir, 'scratch.ts'))).rejects.toThrow();
  }, 30_000);

  it('does not take Ctrl-C over for a plan, which has nothing to stop', async () => {
    const onInterrupt = vi.fn(() => () => undefined);
    const io: CliIO = { out: () => undefined, err: () => undefined, onInterrupt };
    expect(await run(['run', 'fix the bug', '--root', dir], io)).toBe(EXIT_OK);
    expect(onInterrupt).not.toHaveBeenCalled();
  });
});
