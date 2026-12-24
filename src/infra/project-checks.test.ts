/**
 * Finding a workspace's checks, and reading what they say.
 *
 * Outputs quoted here were captured from the real tools: Go 1.25, Cargo 1.91
 * and pytest 7.2.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ValidationEngine, verificationVerdict } from '../core/execution/validation.js';
import type { CommandOutcome, CommandRequest, CommandRunnerPort } from '../core/ports.js';
import { discoverProjectChecks, toValidationCommands } from './project-checks.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

async function workspace(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'routepilot-checks-'));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

/** A runner that answers every command the same way. */
function answering(outcome: Partial<CommandOutcome>) {
  const requests: CommandRequest[] = [];
  const runner: CommandRunnerPort = {
    run: (request) => {
      requests.push(request);
      return Promise.resolve({
        started: true,
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        ...outcome,
      });
    },
  };
  return { runner, requests };
}

const shown = async (dir: string, options = {}) =>
  (await discoverProjectChecks(dir, { env: {}, ...options })).checks.map(
    ({ check, display, source }) => `${check}: ${display} (${source})`,
  );

/** What a tests check concludes from one command outcome. */
async function verdict(files: Record<string, string>, outcome: Partial<CommandOutcome>) {
  const dir = await workspace(files);
  const { checks } = await discoverProjectChecks(dir, { env: {} });
  const engine = new ValidationEngine({
    runner: answering(outcome).runner,
    commands: toValidationCommands(checks),
  });
  const report = await engine.run({ checks: ['tests'], rationale: '' }, dir);
  return { passed: report.results[0]?.passed, verdict: verificationVerdict(report) };
}

describe('finding checks', () => {
  it('reads each kind of manifest', async () => {
    expect(await shown(await workspace({ 'go.mod': 'module x\n' }))).toEqual([
      'syntax: go vet ./... (go.mod)',
      'build: go build ./... (go.mod)',
      'tests: go test ./... (go.mod)',
    ]);
    expect(await shown(await workspace({ 'Cargo.toml': '[package]\nname = "x"\n' }))).toEqual([
      'syntax: cargo check --tests (Cargo.toml)',
      'build: cargo build (Cargo.toml)',
      'tests: cargo test (Cargo.toml)',
    ]);
    expect(await shown(await workspace({ 'pyproject.toml': '[tool.pytest.ini_options]' }))).toEqual(
      ['syntax: parse every .py file (pyproject.toml)', 'tests: python -m pytest (pyproject.toml)'],
    );
  });

  it('covers every member of a Cargo workspace', async () => {
    const dir = await workspace({ 'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n' });
    expect(await shown(dir)).toContain('tests: cargo test --workspace (Cargo.toml)');
  });

  it('runs the checks of every project in a mixed repository', async () => {
    const dir = await workspace({
      'package.json': '{"scripts":{"test":"vitest"}}',
      'go.mod': 'module x\n',
    });
    const { checks } = await discoverProjectChecks(dir);
    const { runner, requests } = answering({ stdout: 'ok  x 0.1s' });
    const engine = new ValidationEngine({ runner, commands: toValidationCommands(checks) });
    const report = await engine.run({ checks: ['tests'], rationale: '' }, dir);
    expect(requests).toHaveLength(2);
    expect(report.results.map((result) => result.passed)).toEqual([true, true]);
  });

  it('declares nothing for a repository that says nothing', async () => {
    expect(await shown(await workspace({ 'main.py': 'x = 1\n', 'package.json': '{' }))).toEqual([]);
  });

  it('ignores the test script npm init writes', async () => {
    const script = 'echo "Error: no test specified" && exit 1';
    const manifest = JSON.stringify({ scripts: { test: script } });
    expect(await shown(await workspace({ 'package.json': manifest }))).toEqual([]);
  });
});

describe('pytest', () => {
  it('is not taken from a comment', async () => {
    const dir = await workspace({ 'requirements.txt': 'flask  # not pytest\n# pytest\n' });
    expect(await shown(dir)).toEqual([]);
  });

  it('says so, rather than failing the run, when it is not installed', async () => {
    // Exit 1 is also what a failing suite returns.
    const dir = await workspace({ 'requirements.txt': 'pytest==9.0.0\n' });
    const found = await discoverProjectChecks(dir, {
      env: {},
      runner: answering({ exitCode: 1, stderr: 'No module named pytest' }).runner,
    });
    expect(found.checks).toEqual([]);
    expect(found.problems[0]).toMatch(/requirements\.txt says.*cannot run it/);
  });

  it('blames nobody when the user interrupts the question', async () => {
    const dir = await workspace({ 'pytest.ini': '' });
    const controller = new AbortController();
    const found = await discoverProjectChecks(dir, {
      env: {},
      signal: controller.signal,
      runner: {
        run: () => {
          controller.abort();
          return Promise.resolve({
            started: true,
            exitCode: null,
            stdout: '',
            stderr: 'cancelled',
            timedOut: false,
          });
        },
      },
    });
    expect(found).toEqual({ checks: [], problems: [] });
  });

  it('uses the activated environment, then the workspace’s own', async () => {
    const dir = await workspace({
      'pytest.ini': '',
      '.venv/bin/python': '',
      'elsewhere/bin/python': '',
    });
    const python = async (env: NodeJS.ProcessEnv) =>
      (await discoverProjectChecks(dir, { env, platform: 'linux' })).checks[0]?.command.command;
    expect(await python({})).toBe(join(dir, '.venv', 'bin', 'python'));
    expect(await python({ VIRTUAL_ENV: join(dir, 'elsewhere') })).toBe(
      join(dir, 'elsewhere', 'bin', 'python'),
    );
  });

  it('runs nothing to describe a plan', async () => {
    // No runner is passed, and there is nothing else to run it with.
    expect(await shown(await workspace({ 'conftest.py': '' }))).toHaveLength(2);
  });
});

describe('a command that found nothing to test', () => {
  const go = { 'go.mod': 'module x\n' };
  const rust = { 'Cargo.toml': '[package]\n' };
  const python = { 'pytest.ini': '' };

  it.each([
    ['go test', go, { stdout: '?   \texample.com/x\t[no test files]\n' }],
    ['go test -run', go, { stdout: 'ok  \texample.com/x\t0.002s [no tests to run]\n' }],
    ['cargo test', rust, { stdout: '\nrunning 0 tests\n\ntest result: ok. 0 passed;\n' }],
    ['pytest', python, { exitCode: 5, stdout: 'no tests ran in 0.01s' }],
  ])('%s proves nothing', async (_name, files, outcome) => {
    expect(await verdict(files, outcome)).toEqual({ passed: null, verdict: 'unverified' });
  });

  it.each([
    ['go test', go, { stdout: 'ok  \texample.com/x\t0.002s\n?   \tx/y\t[no test files]\n' }],
    ['go test, cached', go, { stdout: 'ok  \texample.com/x\t(cached)\n' }],
    ['cargo test', rust, { stdout: 'running 1 test\ntest a ... ok\n\nrunning 0 tests\n' }],
    ['pytest', python, { stdout: '3 passed in 0.02s' }],
  ])('%s with tests passes', async (_name, files, outcome) => {
    expect(await verdict(files, outcome)).toEqual({ passed: true, verdict: 'verified' });
  });

  it.each([
    ['go test', go, { stdout: 'FAIL\texample.com/x [build failed]\n' }],
    ['cargo test', rust, { stderr: 'error: could not compile `x`' }],
    ['pytest', python, { stdout: '1 failed in 0.02s' }],
  ])('%s that fails still fails', async (_name, files, outcome) => {
    const failing = await verdict(files, { exitCode: 1, ...outcome });
    expect(failing).toEqual({ passed: false, verdict: 'failed' });
  });
});

describe('parsing Python', () => {
  const command = process.platform === 'win32' ? 'python' : 'python3';

  /** Null when this machine has no Python to test with. */
  async function parse(files: Record<string, string>) {
    const dir = await workspace({ 'pytest.ini': '', ...files });
    const { checks } = await discoverProjectChecks(dir, { env: {} });
    const args = checks.find(({ check }) => check === 'syntax')?.command.args ?? [];
    return new Promise<{ code: number; stdout: string; files: string[] } | null>((resolve) => {
      execFile(command, [...args], { cwd: dir }, (error, stdout) => {
        const code = error === null ? 0 : error.code;
        // 9009: the Windows Store placeholder.
        if (typeof code !== 'number' || code === 9009) resolve(null);
        else void readdir(dir).then((entries) => resolve({ code, stdout, files: entries }));
      });
    });
  }

  it('finds a syntax error without running or writing anything', async ({ skip }) => {
    const result = await parse({
      'good.py': 'open("ran", "w")\n',
      'pkg/bad.py': 'def broken(:\n',
      '.venv/lib/skipped.py': 'def broken(:\n',
    });
    if (result === null) return skip();
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('bad.py');
    expect(result.stdout).toContain('parsed 2 files');
    expect(result.files.sort()).toEqual(['.venv', 'good.py', 'pkg', 'pytest.ini']);
  });

  it('passes a project that parses', async ({ skip }) => {
    const result = await parse({ 'good.py': 'x = 1\n' });
    if (result === null) return skip();
    expect(result).toMatchObject({ code: 0 });
  });
});
