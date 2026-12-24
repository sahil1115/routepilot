/**
 * An agent breaks a test, is told what the test said, and fixes it.
 *
 * Everything but the model is real: the agent is a process, the check is the
 * project's own, and the agent can only get the answer right by reading the
 * failure out of its prompt.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { invokeCli } from '../test-support/cli-harness.js';
import { makeConfigDocument } from '../test-support/fixtures.js';
import { EXIT_OK } from './exit-codes.js';

const exec = promisify(execFile);

const AGENT = `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.72'); process.exit(0); }
const told = /expected area\\(3\\) to be (\\d+), got/.exec(args.join('\\n'));
writeFileSync('area.mjs', 'export const area = () => ' + (told ? told[1] : '0') + ';\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'stub' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.',
  usage: { input_tokens: 10, output_tokens: 10 } }));
`;

const CHECK = `
import { area } from './area.mjs';
if (area(3) !== 9) {
  console.log('expected area(3) to be 9, got ' + area(3) + ' (HTTP 500)');
  process.exit(1);
}
`;

let dir: string;
let agentDir: string;

beforeEach(async () => {
  vi.stubEnv('CLAUDECODE', '');
  dir = await mkdtemp(join(tmpdir(), 'routepilot-repair-'));
  agentDir = await mkdtemp(join(tmpdir(), 'routepilot-repair-agent-'));
  await writeFile(join(agentDir, 'agent.mjs'), AGENT);
  await writeFile(join(dir, 'area.mjs'), 'export const area = (side) => side * side;\n');
  await writeFile(join(dir, 'check.mjs'), CHECK);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node check.mjs' } }),
  );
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
        budgets: { onExceeded: 'ask' },
        agents: {
          'claude-code': { command: process.execPath, commandArgs: [join(agentDir, 'agent.mjs')] },
        },
        telemetry: { enabled: false },
      }),
    ),
  );
  const git = (...args: string[]) => exec('git', args, { cwd: dir });
  await git('init', '--quiet');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'initial');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const path of [dir, agentDir]) {
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

it('repairs a test it broke, from what the test printed', async () => {
  const result = await invokeCli('run', 'fix the area function', '--root', dir, '--execute');

  expect(result.stdout).toContain('succeeded');
  expect(result.stdout).toContain('gets one chance to fix it');
  expect(result.code).toBe(EXIT_OK);
  expect(await readFile(join(dir, 'area.mjs'), 'utf8')).toContain('=> 9');
}, 60_000);
