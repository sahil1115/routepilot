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
});

describe('stopping everything a command started', () => {
  /**
   * A launcher that runs `script` as its child and does not take that child
   * down when it is killed, as Git for Windows' `git.exe` launcher does not.
   * `cmd.exe` on Windows; `sh` elsewhere, with a command after the child's so
   * that it does not simply become the child by `exec`.
   */
  function launch(script: string, ...args: string[]) {
    if (process.platform === 'win32') {
      return { command: 'cmd.exe', args: ['/d', '/c', process.execPath, script, ...args] };
    }
    const quoted = [process.execPath, script, ...args].map((arg) => `'${arg}'`).join(' ');
    return { command: '/bin/sh', args: ['-c', `${quoted}; exit 0`] };
  }

  async function scratch(script: string): Promise<{ dir: string; path: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'routepilot-tree-'));
    dirs.push(dir);
    const path = join(dir, 'child.cjs');
    await writeFile(path, script);
    return { dir, path };
  }

  async function pidIn(file: string): Promise<number> {
    const pid = Number(await readFile(file, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    return pid;
  }

  it('stops what the command started, not only the command', async () => {
    const { dir, path } = await scratch(
      "require('node:fs').writeFileSync(process.argv[2], String(process.pid));\n" +
        'setInterval(() => {}, 1000);\n',
    );
    const pidFile = join(dir, 'child.pid');

    const outcome = await runner.run({ ...launch(path, pidFile), cwd: dir, timeoutMs: 1_500 });
    expect(outcome.timedOut).toBe(true);

    const pid = await pidIn(pidFile);
    const stopped = await eventually(() => !alive(pid));
    if (!stopped) process.kill(pid, 'SIGKILL');
    expect(stopped).toBe(true);
  }, 20_000);

  it.runIf(process.platform !== 'win32')(
    'kills outright a child that ignores being asked to stop',
    async () => {
      const { dir, path } = await scratch(
        "process.on('SIGTERM', () => {});\n" +
          "require('node:fs').writeFileSync(process.argv[2], String(process.pid));\n" +
          'setInterval(() => {}, 1000);\n',
      );
      const pidFile = join(dir, 'child.pid');

      const outcome = await runner.run({ ...launch(path, pidFile), cwd: dir, timeoutMs: 1_500 });
      expect(outcome.timedOut).toBe(true);

      const pid = await pidIn(pidFile);
      const stopped = await eventually(() => !alive(pid), 8_000);
      if (!stopped) process.kill(pid, 'SIGKILL');
      expect(stopped).toBe(true);
    },
    20_000,
  );

  it.runIf(process.platform !== 'win32')(
    'lets a command that handles the signal clean up, though it was paused first',
    async () => {
      const { dir, path } = await scratch(
        "const fs = require('node:fs');\n" +
          "process.on('SIGTERM', () => { fs.writeFileSync(process.argv[2], 'cleaned up'); process.exit(0); });\n" +
          'setInterval(() => {}, 1000);\n',
      );
      const marker = join(dir, 'cleaned');

      const outcome = await runner.run({
        command: process.execPath,
        args: [path, marker],
        cwd: dir,
        timeoutMs: 1_000,
      });

      expect(outcome.timedOut).toBe(true);
      expect(await readFile(marker, 'utf8')).toBe('cleaned up');
    },
    20_000,
  );

  // Why the tree is found from the process table rather than by starting the
  // command in a process group of its own: Ctrl-C in a terminal reaches only
  // the foreground group, and a command outside it would outlive RoutePilot.
  it.runIf(process.platform !== 'win32')('leaves the command where Ctrl-C reaches it', async () => {
    const ours = await runner.run({
      command: 'ps',
      args: ['-o', 'pgid=', '-p', String(process.pid)],
      cwd: tmpdir(),
      timeoutMs: 5_000,
    });
    const theirs = await runner.run({
      command: '/bin/sh',
      args: ['-c', 'ps -o pgid= -p $$'],
      cwd: tmpdir(),
      timeoutMs: 5_000,
    });

    expect(theirs.stdout.trim()).not.toBe('');
    expect(theirs.stdout.trim()).toBe(ours.stdout.trim());
  });
});
