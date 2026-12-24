/**
 * Cancelling through the registry, and stopping an agent's whole process tree.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentExecutionRequest } from '../core/types/agent.js';
import { cheapModel } from '../test-support/routing-fixtures.js';
import { FakeAgentAdapter } from './fake/adapter.js';
import { runProcess } from './process/runner.js';
import { AgentRegistry } from './registry.js';

const request: AgentExecutionRequest = {
  requestId: 'r',
  prompt: 'do it',
  workspaceRoot: '/workspace',
  taskType: 'bug-fix',
  requiredCapabilities: {},
  estimatedContextTokens: 1_000,
};

describe('cancelling through the registry', () => {
  it('cancels the running session', async () => {
    const adapter = new FakeAgentAdapter({
      script: {
        events: Array.from({ length: 50 }, () => ({
          kind: 'assistant-message' as const,
          timestamp: 0,
        })),
        delayMs: 20,
      },
    });
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 60);
    const outcome = await new AgentRegistry([adapter]).execute(request, cheapModel(), {
      signal: controller.signal,
    });

    expect(outcome.result.failureType).toBe('USER_CANCELLED');
    expect(adapter.cancelled).toHaveLength(1);
  });

  it('starts nothing when cancelled before an adapter was chosen', async () => {
    const adapter = new FakeAgentAdapter();
    const outcome = await new AgentRegistry([adapter]).execute(request, cheapModel(), {
      signal: AbortSignal.abort(),
    });
    expect(outcome).toMatchObject({ attempts: [], result: { status: 'cancelled' } });
    expect(adapter.executions).toHaveLength(0);
  });

  it('does not sit out a retry delay, or retry after it', async () => {
    const adapter = new FakeAgentAdapter({ script: { failuresBeforeSuccess: 5 } });
    const controller = new AbortController();
    const outcome = await new AgentRegistry([adapter]).execute(request, cheapModel(), {
      signal: controller.signal,
      // Never settles, so only the signal can end the wait.
      sleep: () => {
        setTimeout(() => {
          controller.abort();
        }, 10);
        return new Promise<void>(() => undefined);
      },
    });
    expect(outcome.result.status).toBe('cancelled');
    expect(adapter.executions).toHaveLength(1);
  });
});

describe('stopping an agent', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
    );
  });

  it('stops the shells it started as well', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'routepilot-tree-'));
    dirs.push(dir);
    const script = join(dir, 'child.cjs');
    const pidFile = join(dir, 'pid');
    await writeFile(
      script,
      "require('node:fs').writeFileSync(process.argv[2], String(process.pid));\n" +
        "console.log('up');\nsetInterval(() => {}, 1000);\n",
    );
    // A shell, because it does not take its child down with it. Node does.
    const handle =
      process.platform === 'win32'
        ? runProcess({
            command: 'cmd.exe',
            args: ['/d', '/c', process.execPath, script, pidFile],
            cwd: dir,
            timeoutMs: 30_000,
          })
        : runProcess({
            command: '/bin/sh',
            args: ['-c', `'${process.execPath}' '${script}' '${pidFile}'; exit 0`],
            cwd: dir,
            timeoutMs: 30_000,
          });

    for await (const line of handle.lines) if (line === 'up') handle.cancel();
    expect((await handle.result).outcome).toBe('cancelled');

    const pid = Number(await readFile(pidFile, 'utf8'));
    let alive = true;
    for (let i = 0; i < 60 && alive; i += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
      }
    }
    if (alive) process.kill(pid, 'SIGKILL');
    expect(alive).toBe(false);
  }, 30_000);
});
