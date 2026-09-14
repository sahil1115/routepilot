import { describe, expect, it } from 'vitest';
import { ValidationEngine, verificationVerdict } from './validation.js';
import type { CommandRequest, CommandOutcome } from '../ports.js';

const PASS: CommandOutcome = {
  started: true,
  exitCode: 0,
  stdout: 'ok',
  stderr: '',
  timedOut: false,
};

describe('acceptance command gate', () => {
  it('runs every acceptance command with cwd and captures failing output', async () => {
    const calls: CommandRequest[] = [];
    const engine = new ValidationEngine({
      runner: {
        run(request) {
          calls.push(request);
          return Promise.resolve(
            request.command === 'second'
              ? { ...PASS, exitCode: 1, stdout: 'missing feature', stderr: 'assertion failed' }
              : PASS,
          );
        },
      },
      acceptance: [
        { command: 'first', args: [] },
        { command: 'second', args: ['--check'] },
      ],
    });
    const report = await engine.validate('bug-fix', 'single-file', '/workspace');
    expect(calls.map((call) => [call.command, call.cwd])).toEqual([
      ['first', '/workspace'],
      ['second', '/workspace'],
    ]);
    expect(report.results.at(-1)?.output).toContain('assertion failed');
    expect(verificationVerdict(report)).toBe('failed');
  });

  it('keeps a skipped acceptance check unverified even when tests pass', async () => {
    const engine = new ValidationEngine({
      runner: {
        run: (request) =>
          Promise.resolve(
            request.command === 'missing' ? { ...PASS, started: false, exitCode: null } : PASS,
          ),
      },
      commands: { tests: { command: 'tests', args: [] } },
      acceptance: [
        { command: 'ok', args: [] },
        { command: 'missing', args: [] },
      ],
    });
    const report = await engine.validate('feature-implementation', 'single-file', '/workspace');
    expect(report.passed).toBe(true);
    expect(report.evaluated).toBe(true);
    expect(report.skipped).toContain('acceptance');
    expect(verificationVerdict(report)).toBe('unverified');
  });

  it('runs explicit acceptance even for a task with no code changes', () => {
    const engine = new ValidationEngine({
      runner: { run: () => Promise.resolve(PASS) },
      acceptance: [{ command: 'check', args: [] }],
    });
    expect(engine.planFor('explanation', 'single-file').checks).toEqual(['acceptance']);
  });
});
