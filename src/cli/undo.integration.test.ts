/**
 * `routepilot undo`, from a real run to the files on disk.
 *
 * Drives the real `run(argv)` with a spawned stub agent that edits the
 * workspace the way an agent would, then undoes it through the CLI.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invokeCli } from '../test-support/cli-harness.js';
import { makeConfigDocument } from '../test-support/fixtures.js';
import { createStubCommand, type StubCli } from '../test-support/stub-cli.js';
import { EXIT_ERROR, EXIT_OK } from './exit-codes.js';

const exec = promisify(execFile);
let dir: string;
let agent: StubCli | null = null;

async function git(...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd: dir })).stdout;
}

beforeEach(async () => {
  vi.stubEnv('CLAUDECODE', '');
  dir = await mkdtemp(join(tmpdir(), 'routepilot-undo-cli-'));
  await git('init', '--quiet');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  await git('config', 'core.autocrlf', 'false');
  await writeFile(join(dir, 'index.ts'), 'export const x = 1;\n');
  await writeFile(join(dir, 'util.ts'), 'export const y = 2;\n');
  // The telemetry store is deliberately inside the workspace and not ignored:
  // undo must leave it alone all the same.
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'initial');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await agent?.cleanup();
  agent = null;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function configure(writeFiles: Record<string, string | null>): Promise<void> {
  agent = await createStubCommand({
    writeFiles,
    stdout: [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'stub' }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done.',
        usage: { input_tokens: 1000, output_tokens: 200 },
      }),
    ],
  });
  await writeFile(join(dir, '.git', 'info', 'exclude'), 'routepilot.config.json\n');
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
        agents: { 'claude-code': { command: agent.command, commandArgs: agent.commandArgs } },
        telemetry: { enabled: true, storagePath: join(dir, 'store') },
      }),
    ),
    'utf8',
  );
}

const cli = (...argv: string[]) => invokeCli(...argv, '--root', dir);
const read = (path: string) => readFile(join(dir, path), 'utf8').catch(() => null);

describe('routepilot undo', () => {
  it('puts back what a run changed and keeps the user’s own work', async () => {
    await configure({ 'index.ts': 'broken\n', 'util.ts': null, 'scratch.ts': 'junk\n' });
    await writeFile(join(dir, 'notes.md'), 'mine\n');

    const ran = await cli('run', 'fix the bug', '--execute', '--adapter', 'claude-code');
    expect(ran.stdout).toContain('routepilot undo puts back the 3 files this run changed');
    expect(await read('index.ts')).toBe('broken\n');

    const listed = await cli('undo', '--list');
    expect(listed.code).toBe(EXIT_OK);
    expect(listed.stdout).toContain('can be undone');
    const json = JSON.parse((await cli('undo', '--list', '--json')).stdout) as {
      runs: { changes: { path: string }[] }[];
    };
    expect(json.runs[0]?.changes.map((change) => change.path)).toEqual([
      'index.ts',
      'scratch.ts',
      'util.ts',
    ]);

    const preview = await cli('undo', '--dry-run');
    expect(preview.stdout).toContain('Would undo');
    expect(preview.stdout).toContain('remove (the run created it)');
    expect(await read('index.ts')).toBe('broken\n');

    const undone = await cli('undo');
    expect(undone.code).toBe(EXIT_OK);
    expect(undone.stdout).toContain('Undid');
    expect(await read('index.ts')).toBe('export const x = 1;\n');
    expect(await read('util.ts')).toBe('export const y = 2;\n');
    expect(await read('scratch.ts')).toBeNull();
    expect(await read('notes.md')).toBe('mine\n');
    // Only the user's notes and RoutePilot's own store differ from the commit.
    const left = (await git('status', '--porcelain', '--untracked-files=all'))
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('?? store/'));
    expect(left).toEqual(['?? notes.md']);
    expect(await read('store/routepilot.sqlite')).not.toBeNull();

    const again = await cli('undo');
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).toContain('Nothing to undo for');
    expect(again.stdout).toContain('already back as it was');

    // Telemetry learns the run was reverted, once.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'store', 'routepilot.sqlite'));
    const signals = db.prepare('SELECT signal FROM user_signals').all();
    db.close();
    expect(signals).toEqual([{ signal: 'reverted' }]);
  });

  it('refuses to discard an edit made after the run, unless forced', async () => {
    await configure({ 'index.ts': 'broken\n' });
    await cli('run', 'fix the bug', '--execute', '--adapter', 'claude-code');
    await writeFile(join(dir, 'index.ts'), 'fixed by hand\n');

    const refused = await cli('undo');
    expect(refused.code).toBe(EXIT_ERROR);
    expect(refused.stderr).toContain('changed again after the run');
    expect(await read('index.ts')).toBe('fixed by hand\n');

    const forced = await cli('undo', '--force');
    expect(forced.code).toBe(EXIT_OK);
    const recovery = /git cat-file -p ([0-9a-f]{40})/.exec(forced.stdout)?.[1] ?? '';
    expect(await git('cat-file', '-p', recovery)).toBe('fixed by hand\n');
    expect(await read('index.ts')).toBe('export const x = 1;\n');
  });

  it('says plainly when there is nothing to undo', async () => {
    const result = await cli('undo');
    expect(result.code).toBe(EXIT_ERROR);
    expect(result.stderr).toContain('nothing to undo');
  });
});
