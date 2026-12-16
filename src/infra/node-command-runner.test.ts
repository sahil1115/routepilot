/**
 * The command runner, against real processes.
 *
 * What matters most is the timeout: a command that runs too long must stop, all
 * of it, and say it was stopped rather than that it failed.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { NodeCommandRunner } from './node-command-runner.js';

const runner = new NodeCommandRunner();
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

const node = (script: string, timeoutMs = 10_000) =>
  runner.run({ command: process.execPath, args: ['-e', script], cwd: tmpdir(), timeoutMs });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function eventually(check: () => boolean, ms = 5_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

describe('running a command', () => {
  it('captures output and a clean exit', async () => {
    const outcome = await node('process.stdout.write("hello")');
    expect(outcome).toMatchObject({ started: true, exitCode: 0, stdout: 'hello', timedOut: false });
  });

  it('reports a non-zero exit as the command’s own verdict', async () => {
    const outcome = await node('process.exit(3)');
    expect(outcome).toMatchObject({ started: true, exitCode: 3, timedOut: false });
  });

  it('says a command that does not exist never started', async () => {
    const outcome = await runner.run({
      command: 'routepilot-no-such-command',
      args: [],
      cwd: tmpdir(),
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ started: false, exitCode: null, timedOut: false });
  });

  it('stops a command that runs too long, and says so', async () => {
    const started = Date.now();
    const outcome = await node('setInterval(() => {}, 1000)', 500);

    expect(outcome).toMatchObject({ started: true, exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  // The Windows case. `git` there is Git for Windows' launcher, which runs the
  // real `git.exe` as its child, and killing the launcher alone left the scan
  // running. `cmd.exe` stands in for the launcher: like it, and unlike Node, it
  // does not take its children down when it is killed.
  it.runIf(process.platform === 'win32')(
    'stops what the command started, not only the command',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'routepilot-tree-'));
      dirs.push(dir);
      const script = join(dir, 'hang.cjs');
      const pidFile = join(dir, 'child.pid');
      await writeFile(
        script,
        "require('node:fs').writeFileSync(process.argv[2], String(process.pid));\n" +
          'setInterval(() => {}, 1000);\n',
      );

      const outcome = await runner.run({
        command: 'cmd.exe',
        args: ['/d', '/c', process.execPath, script, pidFile],
        cwd: dir,
        timeoutMs: 1_500,
      });
      expect(outcome.timedOut).toBe(true);

      const pid = Number(await readFile(pidFile, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      const stopped = await eventually(() => !alive(pid));
      if (!stopped) process.kill(pid);
      expect(stopped).toBe(true);
    },
    20_000,
  );
});
