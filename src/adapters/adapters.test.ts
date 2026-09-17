/**
 * Adapter tests, driven by real child processes.
 *
 * Covers the behaviours the phase names: streaming, tool calls, errors,
 * cancellation, timeout, provider unavailable, model unavailable, retry and
 * fallback.
 *
 * These use stub CLIs written to disk and executed for real, so the spawn path,
 * stdout buffering, line splitting, exit codes, signals and timeouts are all
 * genuinely exercised. **That still does not make an adapter verified** — see
 * `verification.ts`. Mocks prove an adapter handles the shapes it was told to
 * expect; only a real run proves those are the shapes the tool emits.
 */

import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentEvent, AgentExecutionRequest } from '../core/types/agent.js';
import { makeModel } from '../test-support/fixtures.js';
import {
  claudeFailureTranscript,
  claudePermissionBlockedTranscript,
  claudeSuccessTranscript,
  createStubCommand,
  cursorSuccessTranscript,
  type StubCli,
} from '../test-support/stub-cli.js';
import { ClaudeCodeAdapter } from './claude-code/adapter.js';
import { CursorCliAdapter } from './cursor/adapter.js';
import { DirectProviderAdapter, type FetchLike, type ProviderProtocol } from './direct/adapter.js';
import { FakeAgentAdapter } from './fake/adapter.js';
import { AgentRegistry } from './registry.js';
import { runProcess } from './process/runner.js';
import {
  ADAPTER_VERIFICATION,
  isSupported,
  LOOP_VERIFICATION,
  verificationFor,
} from './verification.js';

const stubs: StubCli[] = [];

afterEach(async () => {
  await Promise.all(stubs.splice(0).map((stub) => stub.cleanup()));
});

async function stub(behaviour: Parameters<typeof createStubCommand>[0]): Promise<StubCli> {
  const created = await createStubCommand(behaviour);
  stubs.push(created);
  return created;
}

const model = makeModel({ modelId: 'test-model-1' });

function request(overrides: Partial<AgentExecutionRequest> = {}): AgentExecutionRequest {
  return {
    requestId: 'req-1',
    prompt: 'add a test for the parser',
    workspaceRoot: process.cwd(),
    taskType: 'test-generation',
    requiredCapabilities: { toolUse: true, agenticExecution: true },
    ...overrides,
  };
}

/** Collect every event a session emits. */
async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

// ---------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------

describe('process runner', () => {
  it('streams stdout line by line as it arrives', async () => {
    const cli = await stub({ stdout: ['one', 'two', 'three'] });

    const handle = runProcess({
      command: cli.command,
      args: [...cli.commandArgs],
      cwd: cli.dir,
      timeoutMs: 30_000,
    });

    const lines: string[] = [];
    for await (const line of handle.lines) lines.push(line);
    const result = await handle.result;

    expect(lines).toEqual(['one', 'two', 'three']);
    expect(result.outcome).toBe('exited');
    expect(result.exitCode).toBe(0);
  });

  it('reports a non-zero exit code and captures stderr', async () => {
    const cli = await stub({ stderr: 'boom', exitCode: 3 });

    const handle = runProcess({
      command: cli.command,
      args: [...cli.commandArgs],
      cwd: cli.dir,
      timeoutMs: 30_000,
    });
    for await (const line of handle.lines) void line;
    const result = await handle.result;

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('boom');
  });

  it('counts the output cap in bytes, not characters', async () => {
    // The cap is named in bytes and was measured with `String.length`, which
    // counts UTF-16 units. Ten three-byte characters read as ten, so output
    // three times over the limit was accepted and the memory cap did not hold.
    const cli = await stub({ stdout: ['€'.repeat(10)] });

    const handle = runProcess({
      command: cli.command,
      args: [...cli.commandArgs],
      cwd: cli.dir,
      timeoutMs: 30_000,
      // Above the 10-character count, below the 30-byte reality.
      maxOutputBytes: 20,
    });

    for await (const line of handle.lines) void line;
    const result = await handle.result;

    expect(result.truncated).toBe(true);
  });

  it('does not truncate output that genuinely fits', async () => {
    // The positive control: counting bytes must not make the cap fire early.
    const cli = await stub({ stdout: ['abcdefghij'] });

    const handle = runProcess({
      command: cli.command,
      args: [...cli.commandArgs],
      cwd: cli.dir,
      timeoutMs: 30_000,
      maxOutputBytes: 20,
    });

    const lines: string[] = [];
    for await (const line of handle.lines) lines.push(line);
    const result = await handle.result;

    expect(result.truncated).toBe(false);
    expect(lines).toEqual(['abcdefghij']);
  });

  // Windows has no ignorable SIGTERM -- `child.kill` terminates unconditionally
  // -- so the escalation cannot be provoked there. Skipped rather than adjusted
  // to pass, because a test that cannot exercise the path should not claim to.
  it.skipIf(process.platform === 'win32')(
    'escalates to SIGKILL when a process ignores SIGTERM',
    async () => {
      // `child.killed` is true the moment SIGTERM is *sent*, so the escalation
      // guard `!child.killed` was never satisfied and SIGKILL was never reached.
      // Before the fix this test hangs: the process survives and never closes.
      const cli = await stub({ stdout: ['started'], hang: true, ignoreSigterm: true });

      const handle = runProcess({
        command: cli.command,
        args: [...cli.commandArgs],
        cwd: cli.dir,
        timeoutMs: 300,
        killEscalationMs: 200,
      });

      for await (const line of handle.lines) void line;
      const result = await handle.result;

      expect(result.outcome).toBe('timed-out');
    },
    15_000,
  );

  it('times out a hanging process rather than waiting forever', async () => {
    const cli = await stub({ stdout: ['started'], hang: true });

    const handle = runProcess({
      command: cli.command,
      args: [...cli.commandArgs],
      cwd: cli.dir,
      timeoutMs: 400,
    });
    for await (const line of handle.lines) void line;
    const result = await handle.result;

    expect(result.outcome).toBe('timed-out');
  });

  it('cancels a running process on request', async () => {
    const cli = await stub({ stdout: ['started'], hang: true });

    const handle = runProcess({
      command: cli.command,
      args: [...cli.commandArgs],
      cwd: cli.dir,
      timeoutMs: 30_000,
    });
    setTimeout(() => {
      handle.cancel();
    }, 200);

    for await (const line of handle.lines) void line;
    const result = await handle.result;

    expect(result.outcome).toBe('cancelled');
  });

  it('reports a missing executable instead of throwing', async () => {
    const handle = runProcess({
      command: 'routepilot-definitely-not-a-real-command',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 5_000,
    });

    for await (const line of handle.lines) void line;
    const result = await handle.result;

    expect(result.outcome).toBe('spawn-failed');
  });

  it('passes arguments through verbatim, without a shell', async () => {
    // The decisive security property: a prompt full of shell metacharacters
    // must arrive as one argument, not as a command (spec section 51).
    const recorded = join(process.cwd(), 'node_modules', '.routepilot-verbatim.json');
    const recording = await stub({ stdout: [], recordArgsTo: recorded });

    const dangerous = 'fix; rm -rf / && echo `whoami` $(id) "quoted"';
    const handle = runProcess({
      command: recording.command,
      args: [...recording.commandArgs, '--prompt', dangerous],
      cwd: recording.dir,
      timeoutMs: 30_000,
    });
    for await (const line of handle.lines) void line;
    await handle.result;

    const args = JSON.parse(await readFile(recorded, 'utf8')) as string[];
    expect(args).toEqual(['--prompt', dangerous]);
  });
});

// ---------------------------------------------------------------------------
// Claude Code adapter
// ---------------------------------------------------------------------------

describe('Claude Code adapter', () => {
  it('streams normalised events, including tool calls', async () => {
    const cli = await stub({ stdout: claudeSuccessTranscript() });
    const adapter = new ClaudeCodeAdapter({
      command: cli.command,
      commandArgs: cli.commandArgs,
      now: () => 1,
    });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    const events = await collect(session.events);

    expect(events.map((e) => e.kind)).toEqual([
      'assistant-message',
      'assistant-message',
      'tool-call',
      'tool-result',
      'completed',
    ]);
    expect(events.find((e) => e.kind === 'tool-call')?.tool).toBe('Read');
    expect(events.find((e) => e.kind === 'tool-result')?.ok).toBe(true);
  });

  it('reports success with token usage', async () => {
    const cli = await stub({ stdout: claudeSuccessTranscript() });
    const adapter = new ClaudeCodeAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    const result = await session.result;

    expect(result.status).toBe('completed');
    expect(result.usage?.inputTokens).toBe(1200);
    expect(result.usage?.outputTokens).toBe(340);
    // Reads and writes both survive. An earlier normaliser took one *or* the
    // other with `??`, so a result reporting both lost the write entirely.
    expect(result.usage?.cacheReadTokens).toBe(800);
    expect(result.usage?.cacheWriteTokens).toBe(500);
    // The CLI's own figure, kept as a cross-check and never billed from.
    expect(result.usage?.reportedCost).toBe(0.0123);
  });

  it('reports a failure result without blaming the model', async () => {
    const cli = await stub({ stdout: claudeFailureTranscript() });
    const adapter = new ClaudeCodeAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    const result = await session.result;

    expect(result.status).toBe('failed');
    // A tool error is not evidence about the model (spec section 22).
    expect(result.failureType).toBe('TOOL_FAILURE');
    expect(result.failureType).not.toBe('MODEL_WEAKNESS');
  });

  it('does not report success when every tool call was refused', async () => {
    // The defect this covers cost a real verification run: Claude Code cannot
    // prompt for tool permission in print mode, so it declined every write and
    // still emitted `subtype: "success"`. The adapter reported `completed`, and
    // the user was told a task had succeeded that had changed nothing.
    const cli = await stub({ stdout: claudePermissionBlockedTranscript() });
    const adapter = new ClaudeCodeAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const result = await (await adapter.execute(request({ workspaceRoot: cli.dir }), model)).result;

    expect(result.status).toBe('failed');
    // Being denied permission is a configuration problem, never evidence about
    // the model (spec section 22). Scoring it as weakness would teach the
    // learner to avoid a model that was never allowed to try.
    expect(result.failureType).toBe('ENVIRONMENT_FAILURE');
    expect(result.failureType).not.toBe('MODEL_WEAKNESS');
    expect(result.errorSummary).toContain('permission');
  });

  it('names the permission mode that was set, when one was', async () => {
    const cli = await stub({ stdout: claudePermissionBlockedTranscript() });
    const adapter = new ClaudeCodeAdapter({
      command: cli.command,
      commandArgs: cli.commandArgs,
      permissionMode: 'plan',
    });

    const result = await (await adapter.execute(request({ workspaceRoot: cli.dir }), model)).result;
    expect(result.errorSummary).toContain('plan');
  });

  it('still reports success when refused calls did not stop the work', async () => {
    // The positive control. A run that hit a refusal and went on to change
    // files did its job, and must not be downgraded -- otherwise this guard
    // would turn every partially-blocked success into a failure.
    const cli = await stub({
      stdout: [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc' }),
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: {} }] },
        }),
        JSON.stringify({
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', is_error: true }] },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', id: 'tu_2', name: 'Edit', input: { file_path: 'a.ts' } }],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'tu_2', is_error: false }] },
        }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'abc' }),
      ],
    });
    const adapter = new ClaudeCodeAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const result = await (await adapter.execute(request({ workspaceRoot: cli.dir }), model)).result;

    expect(result.status).toBe('completed');
    expect(result.changedFiles).toContain('a.ts');
  });

  it('correlates parallel tool calls by id, not by arrival order', async () => {
    // Claude Code announces several tool calls before any of them answers, and
    // the answers come back in their own order. Pairing each result with the
    // most recent call credited a refused edit with a successful read's outcome.
    const cli = await stub({
      stdout: [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc' }),
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'a', name: 'Edit', input: { file_path: 'blocked.ts' } },
              { type: 'tool_use', id: 'b', name: 'Write', input: { path: 'written.ts' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'b' },
              { type: 'tool_result', tool_use_id: 'a', is_error: true },
            ],
          },
        }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'abc' }),
      ],
    });
    const adapter = new ClaudeCodeAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const result = await (await adapter.execute(request({ workspaceRoot: cli.dir }), model)).result;

    // `b` succeeded out of order and used the `path` key; `a` was refused.
    expect(result.changedFiles).toEqual(['written.ts']);
    expect(result.status).toBe('completed');
  });

  it('classifies a budget failure as BUDGET_EXCEEDED', async () => {
    const cli = await stub({ stdout: claudeFailureTranscript('error_max_budget') });
    const adapter = new ClaudeCodeAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    expect((await session.result).failureType).toBe('BUDGET_EXCEEDED');
  });

  it('times out and classifies it as TIMEOUT', async () => {
    const cli = await stub({ stdout: ['{"type":"system","subtype":"init"}'], hang: true });
    const adapter = new ClaudeCodeAdapter({
      command: cli.command,
      commandArgs: cli.commandArgs,
      timeoutMs: 400,
    });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    const result = await session.result;

    expect(result.status).toBe('failed');
    expect(result.failureType).toBe('TIMEOUT');
  });

  it('cancels a run and reports USER_CANCELLED, not a failure', async () => {
    const cli = await stub({ stdout: ['{"type":"system","subtype":"init"}'], hang: true });
    const adapter = new ClaudeCodeAdapter({
      command: cli.command,
      commandArgs: cli.commandArgs,
      timeoutMs: 30_000,
    });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    setTimeout(() => void adapter.cancel(session.id), 200);
    const result = await session.result;

    expect(result.status).toBe('cancelled');
    expect(result.failureType).toBe('USER_CANCELLED');
  });

  it('reports an actionable setup error when the CLI is missing', async () => {
    const adapter = new ClaudeCodeAdapter({ command: 'routepilot-no-such-claude' });
    const status = await adapter.getStatus();

    expect(status.available).toBe(false);
    expect(status.detail).toContain('was not found');
    expect(status.detail).toContain('claude.com/claude-code');
  });

  it('classifies a missing binary as ENVIRONMENT_FAILURE, never model weakness', async () => {
    const adapter = new ClaudeCodeAdapter({ command: 'routepilot-no-such-claude' });

    const session = await adapter.execute(request(), model);
    const result = await session.result;

    expect(result.failureType).toBe('ENVIRONMENT_FAILURE');
  });

  it('passes the provider-native model id and documented flags', async () => {
    const recorded = join(process.cwd(), 'node_modules', '.routepilot-args.json');
    const recording = await stub({ stdout: [], recordArgsTo: recorded });
    const adapter = new ClaudeCodeAdapter({
      command: recording.command,
      commandArgs: recording.commandArgs,
      newSessionId: () => '11111111-2222-3333-4444-555555555555',
    });

    const session = await adapter.execute(request({ workspaceRoot: recording.dir }), model);
    await session.result;

    const args = JSON.parse(await readFile(recorded, 'utf8')) as string[];
    expect(args).toContain('--print');
    expect(args[args.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(args).toContain('--verbose');
    expect(args[args.indexOf('--model') + 1]).toBe('test-model-1');
    expect(args[args.indexOf('--session-id') + 1]).toBe('11111111-2222-3333-4444-555555555555');
    // The prompt is one argument, never spliced into a command string.
    expect(args).toContain('add a test for the parser');
  });

  it('delivers the escalation handoff in the prompt it sends', async () => {
    // What the 2026-09-16 escalation was said to prove and did not. The runner
    // built this summary and put it on the request; the adapter sent
    // `request.prompt` and dropped it, so the stronger model was handed a
    // workspace another model had edited and no account of what happened.
    const recorded = join(process.cwd(), 'node_modules', '.routepilot-handoff.json');
    const recording = await stub({ stdout: [], recordArgsTo: recorded });
    const adapter = new ClaudeCodeAdapter({
      command: recording.command,
      commandArgs: recording.commandArgs,
    });

    const session = await adapter.execute(
      request({
        workspaceRoot: recording.dir,
        priorAttemptSummary: 'Renamed sessionId to id in src/session.ts. Tests still fail.',
      }),
      model,
    );
    await session.result;

    const args = JSON.parse(await readFile(recorded, 'utf8')) as string[];
    const prompt = args[args.indexOf('--print') + 1] ?? '';

    expect(prompt).toContain('add a test for the parser');
    expect(prompt).toContain('Renamed sessionId to id in src/session.ts');
  });

  it('sends no handoff section on a first attempt', async () => {
    const recorded = join(process.cwd(), 'node_modules', '.routepilot-no-handoff.json');
    const recording = await stub({ stdout: [], recordArgsTo: recorded });
    const adapter = new ClaudeCodeAdapter({
      command: recording.command,
      commandArgs: recording.commandArgs,
    });

    const session = await adapter.execute(request({ workspaceRoot: recording.dir }), model);
    await session.result;

    const args = JSON.parse(await readFile(recorded, 'utf8')) as string[];
    expect(args[args.indexOf('--print') + 1]).toBe('add a test for the parser');
  });

  it('declines a request needing a capability it lacks', () => {
    const adapter = new ClaudeCodeAdapter();
    const decision = adapter.canHandle(request({ workspaceRoot: '' }));

    expect(decision.supported).toBe(false);
    expect(decision.reason).toContain('workspace root');
  });

  it('declines a model from a provider it cannot reach', () => {
    // Selection used to ignore the model entirely and pick by capability and
    // id order, so a "provider fallback" handed this CLI whatever the other
    // provider called its model and changed nothing but the label in
    // telemetry.
    const adapter = new ClaudeCodeAdapter();
    const decision = adapter.canHandle(
      request(),
      makeModel({ id: 'openai/gpt-x', providerId: 'openai', modelId: 'gpt-x' }),
    );

    expect(decision.supported).toBe(false);
    expect(decision.reason).toContain('openai');
  });

  it('accepts a model from the provider it serves', () => {
    const adapter = new ClaudeCodeAdapter();
    const decision = adapter.canHandle(
      request(),
      makeModel({ id: 'anthropic/haiku', providerId: 'anthropic', modelId: 'haiku' }),
    );

    expect(decision.supported).toBe(true);
  });

  it('answers about a request alone when no model is named', () => {
    // Absent is not "no provider": a caller asking what this adapter can do in
    // general must not be told it can do nothing.
    expect(new ClaudeCodeAdapter().canHandle(request()).supported).toBe(true);
  });

  it('ignores unrecognised events rather than guessing', () => {
    const adapter = new ClaudeCodeAdapter({ now: () => 0 });

    expect(adapter.normalizeEvent({ type: 'something_new' })).toBeNull();
    expect(adapter.normalizeEvent('not an object')).toBeNull();
    expect(adapter.normalizeEvent(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Cursor CLI adapter
// ---------------------------------------------------------------------------

describe('Cursor CLI adapter', () => {
  it('streams normalised events including file changes', async () => {
    const cli = await stub({ stdout: cursorSuccessTranscript() });
    const adapter = new CursorCliAdapter({
      command: cli.command,
      commandArgs: cli.commandArgs,
      now: () => 1,
    });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    const events = await collect(session.events);

    expect(events.map((e) => e.kind)).toEqual([
      'user-message',
      'assistant-message',
      'tool-call',
      'tool-result',
      'file-change',
      'completed',
    ]);
    expect(events.find((e) => e.kind === 'file-change')?.path).toBe('src/a.ts');
  });

  it('records changed files on the result', async () => {
    const cli = await stub({ stdout: cursorSuccessTranscript() });
    const adapter = new CursorCliAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    const result = await session.result;

    expect(result.status).toBe('completed');
    expect(result.changedFiles).toEqual(['src/a.ts']);
  });

  it('trusts the workspace, and never grants blanket command approval', async () => {
    // The CLI refuses an untrusted directory in non-interactive mode and offers
    // three ways out, which are not equivalent:
    //
    //   --trust  Trust the current workspace without prompting
    //   --force  Force allow commands unless explicitly denied
    //   --yolo   Alias for --force
    //
    // Only the first is scoped to the directory the user named. The other two
    // approve every command for the whole run. Reaching for one of those to
    // make a verification pass would be the single worst change anyone could
    // make to this adapter, so it is asserted rather than trusted to review.
    const argsPath = join(tmpdir(), `routepilot-cursor-args-${String(process.pid)}.json`);
    const cli = await stub({ stdout: cursorSuccessTranscript(), recordArgsTo: argsPath });
    const adapter = new CursorCliAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), model);
    await session.result;

    const argv = JSON.parse(await readFile(argsPath, 'utf8')) as string[];
    await rm(argsPath, { force: true });

    expect(argv).toContain('--trust');
    expect(argv).not.toContain('--force');
    expect(argv).not.toContain('--yolo');
    expect(argv).not.toContain('-f');
  });

  it('passes a fleet-selected model straight through to --model', async () => {
    // Phase 25 adds no fleet logic to any adapter, and this is what makes that
    // safe to say. A model carrying a fleet tier is an ordinary ModelSpec: the
    // adapter sends its provider-native modelId and never reads the label.
    const argsPath = join(tmpdir(), `routepilot-cursor-fleet-${String(process.pid)}.json`);
    const cli = await stub({ stdout: cursorSuccessTranscript(), recordArgsTo: argsPath });
    const adapter = new CursorCliAdapter({ command: cli.command, commandArgs: cli.commandArgs });

    const fleetModel = { ...model, fleetTier: 'expensive' as const };
    const session = await adapter.execute(request({ workspaceRoot: cli.dir }), fleetModel);
    await session.result;

    const argv = JSON.parse(await readFile(argsPath, 'utf8')) as string[];
    await rm(argsPath, { force: true });

    expect(argv[argv.indexOf('--model') + 1]).toBe(fleetModel.modelId);
    // The user's label is routing metadata and has no business on the wire.
    expect(argv).not.toContain('expensive');
    expect(argv).not.toContain('--fleet-tier');
  });

  it('returns an actionable setup error when cursor-agent is absent', async () => {
    // Spec section 19: an unavailable CLI must produce actionable guidance.
    const adapter = new CursorCliAdapter({ command: 'routepilot-no-such-cursor-agent' });
    const status = await adapter.getStatus();

    expect(status.available).toBe(false);
    expect(status.detail).toContain('cursor.com/cli');
    expect(status.detail).toContain('cursor-agent');
    // The editor launcher is a common confusion worth naming.
    expect(status.detail).toContain('editor launcher');
  });

  it('does not claim usage reporting it cannot do', () => {
    const adapter = new CursorCliAdapter();
    expect(adapter.capabilities.usageReporting).toBe(false);
  });

  it('accepts both snake_case and camelCase error flags', () => {
    const adapter = new CursorCliAdapter({ now: () => 0 });

    expect(adapter.normalizeEvent({ type: 'tool_result', is_error: true })?.ok).toBe(false);
    expect(adapter.normalizeEvent({ type: 'tool_result', isError: true })?.ok).toBe(false);
    expect(adapter.normalizeEvent({ type: 'tool_result' })?.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Direct provider adapter
// ---------------------------------------------------------------------------

describe('direct provider adapter', () => {
  const provider = {
    id: 'acme',
    displayName: 'Acme',
    kind: 'cloud' as const,
    endpoint: 'https://api.example.invalid',
    auth: { kind: 'apiKey' as const, envVar: 'ACME_TEST_KEY' },
    timeoutMs: 5_000,
    retry: { maxAttempts: 2, initialDelayMs: 1, backoffMultiplier: 2, maxDelayMs: 10 },
    availability: 'available' as const,
  };

  const protocol: ProviderProtocol = {
    id: 'test',
    encodeRequest: (req) => ({
      path: '/v1/messages',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: req.prompt }),
    }),
    decodeEvent: (chunk) =>
      chunk.startsWith('event:') ? { kind: 'assistant-message', timestamp: 0 } : null,
    decodeResult: (chunks) => ({
      status: chunks.length > 0 ? 'completed' : 'failed',
      changedFiles: [],
    }),
  };

  const okFetch: FetchLike = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: () => Promise.resolve('event: one\nevent: two\n'),
    });

  it('reports unavailable when the credential variable is unset, naming it', async () => {
    const adapter = new DirectProviderAdapter({ provider, protocol, env: {}, fetch: okFetch });
    const status = await adapter.getStatus();

    expect(status.available).toBe(false);
    expect(status.detail).toContain('ACME_TEST_KEY');
    expect(status.detail).toContain('not set');
  });

  it('reports unavailable when the provider is marked unavailable', async () => {
    const adapter = new DirectProviderAdapter({
      provider: { ...provider, availability: 'unavailable' },
      protocol,
      env: { ACME_TEST_KEY: 'secret' },
      fetch: okFetch,
    });

    expect((await adapter.getStatus()).available).toBe(false);
  });

  it('streams decoded events and reports success', async () => {
    const adapter = new DirectProviderAdapter({
      provider,
      protocol,
      env: { ACME_TEST_KEY: 'secret' },
      fetch: okFetch,
    });

    const session = await adapter.execute(request({ requiredCapabilities: {} }), model);
    const events = await collect(session.events);

    expect(events).toHaveLength(2);
    expect((await session.result).status).toBe('completed');
  });

  it('delivers events as chunks arrive, not after the response completes', async () => {
    // The defect: `execute` awaited `response.text()` and the session iterator
    // did `await work` before its first yield, so nothing reached the caller
    // until the whole response had landed -- while `capabilities.streaming`
    // advertised the opposite.
    let releaseSecond = (): void => undefined;
    const secondChunk = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const streamingFetch: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(''),
        body: (async function* () {
          yield new TextEncoder().encode('event: one\n');
          await secondChunk;
          yield new TextEncoder().encode('event: two\n');
        })(),
      });

    const adapter = new DirectProviderAdapter({
      provider,
      protocol,
      env: { ACME_TEST_KEY: 'secret' },
      fetch: streamingFetch,
    });

    const session = await adapter.execute(request({ requiredCapabilities: {} }), model);
    const iterator = session.events[Symbol.asyncIterator]();

    // The decisive assertion: this resolves while the response is still open.
    // Before the fix it deadlocks, because nothing is yielded until `work`
    // finishes and `work` cannot finish until the test releases the chunk.
    const first = await iterator.next();
    if (first.done !== false) throw new Error('no event arrived before the response completed');
    expect(first.value.kind).toBe('assistant-message');

    releaseSecond();

    const second = await iterator.next();
    expect(second.done).toBe(false);
    expect((await iterator.next()).done).toBe(true);
    expect((await session.result).status).toBe('completed');
  });

  it('reads a ReadableStream body as well as an async iterable', async () => {
    // Node's global fetch returns a web ReadableStream. Covered separately so
    // the reader path is not left to a runtime that happens to be iterable.
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: one\nevent'));
        controller.enqueue(new TextEncoder().encode(': two\n'));
        controller.close();
      },
    });

    const adapter = new DirectProviderAdapter({
      provider,
      protocol,
      env: { ACME_TEST_KEY: 'secret' },
      fetch: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          text: () => Promise.resolve(''),
          body: readable,
        }),
    });

    const session = await adapter.execute(request({ requiredCapabilities: {} }), model);

    // Two events despite the second arriving split across chunk boundaries.
    expect(await collect(session.events)).toHaveLength(2);
  });

  it('classifies a missing credential as an environment failure, without sending', async () => {
    // A missing environment variable is a local configuration problem. Sending
    // anyway earned a 401 and a PROVIDER_FAILURE, which blames the provider --
    // and feeds escalation and learning a failure the model never caused.
    let called = false;
    const shouldNotRun: FetchLike = () => {
      called = true;
      return Promise.reject(new Error('the request should never have been sent'));
    };

    const adapter = new DirectProviderAdapter({
      provider,
      protocol,
      env: {},
      fetch: shouldNotRun,
    });

    const session = await adapter.execute(request({ requiredCapabilities: {} }), model);
    const result = await session.result;

    expect(called).toBe(false);
    expect(result.failureType).toBe('ENVIRONMENT_FAILURE');
    expect(result.failureType).not.toBe('PROVIDER_FAILURE');
    // The variable's name, so the fix is obvious. Never its value.
    expect(result.errorSummary).toContain('ACME_TEST_KEY');
  });

  it('sends the credential as a header and never in the body', async () => {
    let seenHeaders: Record<string, string> = {};
    const capturing: FetchLike = (_url, init) => {
      seenHeaders = init.headers;
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve('event: one\n'),
      });
    };

    const adapter = new DirectProviderAdapter({
      provider,
      protocol,
      env: { ACME_TEST_KEY: 'super-secret' },
      fetch: capturing,
    });

    const session = await adapter.execute(request({ requiredCapabilities: {} }), model);
    await session.result;

    expect(seenHeaders['x-api-key']).toBe('super-secret');
  });

  it('redacts the credential from any error it surfaces', async () => {
    const leaking: FetchLike = () =>
      Promise.reject(new Error('connection failed with key super-secret in the message'));

    const adapter = new DirectProviderAdapter({
      provider,
      protocol,
      env: { ACME_TEST_KEY: 'super-secret' },
      fetch: leaking,
    });

    const session = await adapter.execute(request({ requiredCapabilities: {} }), model);
    const result = await session.result;

    expect(result.status).toBe('failed');
    expect(result.errorSummary).not.toContain('super-secret');
    expect(result.errorSummary).toContain('[redacted]');
  });

  it('classifies an HTTP error as PROVIDER_FAILURE', async () => {
    const failing: FetchLike = () =>
      Promise.resolve({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: () => Promise.resolve(''),
      });

    const adapter = new DirectProviderAdapter({
      provider,
      protocol,
      env: { ACME_TEST_KEY: 'secret' },
      fetch: failing,
    });

    const session = await adapter.execute(request({ requiredCapabilities: {} }), model);
    const result = await session.result;

    expect(result.failureType).toBe('PROVIDER_FAILURE');
    expect(result.errorSummary).toContain('503');
  });

  it('refuses work that needs an agent loop', () => {
    const adapter = new DirectProviderAdapter({
      provider,
      protocol,
      env: { ACME_TEST_KEY: 'secret' },
      fetch: okFetch,
    });

    const decision = adapter.canHandle(
      request({ requiredCapabilities: { agenticExecution: true } }),
    );

    expect(decision.supported).toBe(false);
    expect(decision.reason).toContain('coding agent');
  });
});

// ---------------------------------------------------------------------------
// Registry: selection, retry, fallback
// ---------------------------------------------------------------------------

describe('agent registry', () => {
  it('selects the only available adapter', async () => {
    const fake = new FakeAgentAdapter();
    const registry = new AgentRegistry([fake]);

    const selection = await registry.select(request());
    expect(selection.adapter?.id).toBe('fake');
  });

  it('honours a preferred adapter', async () => {
    const a = new FakeAgentAdapter({ id: 'alpha' });
    const b = new FakeAgentAdapter({ id: 'beta' });
    const registry = new AgentRegistry([a, b]);

    const selection = await registry.select(request(), { preferredAdapterId: 'beta' });
    expect(selection.adapter?.id).toBe('beta');
  });

  it('falls back when the preferred adapter is unavailable, and says why', async () => {
    const broken = new FakeAgentAdapter({
      id: 'broken',
      script: { unavailable: 'the tool is not installed' },
    });
    const working = new FakeAgentAdapter({ id: 'working' });
    const registry = new AgentRegistry([broken, working]);

    const selection = await registry.select(request(), { preferredAdapterId: 'broken' });

    expect(selection.adapter?.id).toBe('working');
    expect(selection.rejected).toContainEqual({
      adapterId: 'broken',
      reason: 'the tool is not installed',
    });
  });

  it('does not fall back to another adapter when fallback is disabled', async () => {
    // `allowFallback` was accepted by `select` and never read, so an explicitly
    // restricted run could execute somewhere the caller had not named.
    const broken = new FakeAgentAdapter({
      id: 'broken',
      script: { unavailable: 'the tool is not installed' },
    });
    const working = new FakeAgentAdapter({ id: 'working' });
    const registry = new AgentRegistry([broken, working]);

    const selection = await registry.select(request(), {
      preferredAdapterId: 'broken',
      allowFallback: false,
    });

    expect(selection.adapter).toBeNull();
    expect(selection.rejected).toHaveLength(1);
    expect(selection.rejected[0]?.adapterId).toBe('broken');
    // The caller has to be able to tell "nothing worked" from "I forbade it".
    expect(selection.rejected[0]?.reason).toContain('fallback');
  });

  it('still falls back when fallback is allowed', async () => {
    // The positive control. Without it the fix above could be a blanket refusal
    // and every one of these assertions would still pass.
    const broken = new FakeAgentAdapter({ id: 'broken', script: { unavailable: 'missing' } });
    const working = new FakeAgentAdapter({ id: 'working' });
    const registry = new AgentRegistry([broken, working]);

    const selection = await registry.select(request(), {
      preferredAdapterId: 'broken',
      allowFallback: true,
    });

    expect(selection.adapter?.id).toBe('working');
  });

  it('does not silently run elsewhere when a restricted preferred id is unknown', async () => {
    // A typo must not become an execution on an adapter nobody asked for.
    const working = new FakeAgentAdapter({ id: 'working' });
    const registry = new AgentRegistry([working]);

    const selection = await registry.select(request(), {
      preferredAdapterId: 'typo',
      allowFallback: false,
    });

    expect(selection.adapter).toBeNull();
    expect(selection.rejected[0]?.reason).toContain('is registered');
  });

  it('execute honours allowFallback, not just select', async () => {
    // `execute` computed the flag and handed it to `select`, which dropped it.
    // Asserted through the public path so the wiring is covered too.
    const broken = new FakeAgentAdapter({ id: 'broken', script: { unavailable: 'missing' } });
    const working = new FakeAgentAdapter({ id: 'working' });
    const registry = new AgentRegistry([broken, working]);

    const outcome = await registry.execute(request(), model, {
      preferredAdapterId: 'broken',
      allowFallback: false,
    });

    expect(outcome.adapterId).toBeNull();
    expect(outcome.result.failureType).toBe('ENVIRONMENT_FAILURE');
  });

  it('falls back when an adapter cannot provide a required capability', async () => {
    // Ids chosen so the limited adapter sorts first and is genuinely tried.
    const limited = new FakeAgentAdapter({
      id: 'a-limited',
      capabilities: { agenticExecution: false },
    });
    const full = new FakeAgentAdapter({ id: 'b-full' });
    const registry = new AgentRegistry([limited, full]);

    const selection = await registry.select(request());

    expect(selection.adapter?.id).toBe('b-full');
    expect(selection.rejected[0]?.reason).toContain('agenticExecution');
  });

  it('reports an environment failure when nothing can run, never model weakness', async () => {
    const broken = new FakeAgentAdapter({ id: 'broken', script: { unavailable: 'missing' } });
    const registry = new AgentRegistry([broken]);

    const outcome = await registry.execute(request(), model);

    expect(outcome.result.status).toBe('failed');
    expect(outcome.result.failureType).toBe('ENVIRONMENT_FAILURE');
    expect(outcome.result.failureType).not.toBe('MODEL_WEAKNESS');
    expect(outcome.adapterId).toBeNull();
    expect(outcome.result.errorSummary).toContain('broken: missing');
  });

  it('retries a transient failure and succeeds', async () => {
    const flaky = new FakeAgentAdapter({ id: 'flaky', script: { failuresBeforeSuccess: 1 } });
    const registry = new AgentRegistry([flaky]);

    const outcome = await registry.execute(request(), model, {
      retry: { maxAttempts: 3, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
      sleep: () => Promise.resolve(),
    });

    expect(outcome.result.status).toBe('completed');
    expect(outcome.attempts).toHaveLength(2);
    expect(flaky.attempts).toBe(2);
  });

  it('stops retrying at the attempt limit', async () => {
    const broken = new FakeAgentAdapter({ id: 'broken', script: { failuresBeforeSuccess: 99 } });
    const registry = new AgentRegistry([broken]);

    const outcome = await registry.execute(request(), model, {
      retry: { maxAttempts: 3, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
      sleep: () => Promise.resolve(),
    });

    expect(outcome.result.status).toBe('failed');
    expect(outcome.attempts).toHaveLength(3);
  });

  it('does not retry a failure that a retry cannot fix', async () => {
    const adapter = new FakeAgentAdapter({
      id: 'weak',
      script: {
        result: {
          status: 'failed',
          changedFiles: [],
          failureType: 'MODEL_WEAKNESS',
          errorSummary: 'wrong approach',
        },
      },
    });
    const registry = new AgentRegistry([adapter]);

    const outcome = await registry.execute(request(), model, {
      retry: { maxAttempts: 5, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
      sleep: () => Promise.resolve(),
    });

    // Running the same model again will not fix model weakness; that is
    // escalation's job (Phase 9), not retry's.
    expect(outcome.attempts).toHaveLength(1);
  });

  it('converts a thrown adapter error into a classified failure', async () => {
    const throwing = new FakeAgentAdapter({
      id: 'throwing',
      script: { throwOnExecute: new Error('socket hang up') },
    });
    const registry = new AgentRegistry([throwing]);

    const outcome = await registry.execute(request(), model, {
      retry: { maxAttempts: 1, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
    });

    expect(outcome.result.failureType).toBe('PROVIDER_FAILURE');
    expect(outcome.result.errorSummary).toContain('socket hang up');
  });

  it('does not retry a cancellation', async () => {
    const adapter = new FakeAgentAdapter({
      id: 'cancelled',
      script: {
        result: { status: 'cancelled', changedFiles: [], failureType: 'USER_CANCELLED' },
      },
    });
    const registry = new AgentRegistry([adapter]);

    const outcome = await registry.execute(request(), model, {
      retry: { maxAttempts: 5, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
      sleep: () => Promise.resolve(),
    });

    expect(outcome.attempts).toHaveLength(1);
    expect(outcome.result.status).toBe('cancelled');
  });

  it('refuses to silently replace a registered adapter', () => {
    const registry = new AgentRegistry([new FakeAgentAdapter({ id: 'x' })]);
    expect(() => {
      registry.register(new FakeAgentAdapter({ id: 'x' }));
    }).toThrow(/already registered/);
  });

  it('lists adapters in deterministic order', () => {
    const registry = new AgentRegistry([
      new FakeAgentAdapter({ id: 'zeta' }),
      new FakeAgentAdapter({ id: 'alpha' }),
    ]);
    expect(registry.list().map((a) => a.id)).toEqual(['alpha', 'zeta']);
  });
});

// ---------------------------------------------------------------------------
// Honesty about what is verified
// ---------------------------------------------------------------------------

describe('verification honesty (spec section 2, rule 20)', () => {
  it('claims support only for adapters that have actually run', () => {
    // This asserted that *no* external-tool adapter was supported, which was
    // right for as long as none had been run. On 2026-09-03 the Claude Code
    // adapter executed a real task against Claude Haiku 4.5, so the invariant
    // is now the one that will still be true after the next adapter is
    // verified: support follows evidence, in both directions.
    for (const entry of ADAPTER_VERIFICATION) {
      if (entry.adapterId === 'fake') continue;
      expect(
        isSupported(entry.adapterId),
        `${entry.adapterId}: support must match its verification status`,
      ).toBe(entry.status === 'verified' && entry.evidence !== undefined);
    }
  });

  it('states every adapter status explicitly, so none can be flipped quietly', () => {
    // This guard used to assert that at least one adapter was still unverified
    // and name it, so that claiming otherwise took a deliberate edit here. On
    // 2026-09-06 `direct-provider` was verified against the real Anthropic API
    // and that floor became a demand that the project never finish.
    //
    // The protection was never the count. It was that no status changes without
    // someone editing this line, so the whole map is asserted instead -- which
    // also catches a downgrade and a newly added adapter, neither of which the
    // old form noticed.
    const statuses = Object.fromEntries(
      ADAPTER_VERIFICATION.filter((entry) => entry.adapterId !== 'fake').map((entry) => [
        entry.adapterId,
        entry.status,
      ]),
    );

    expect(statuses).toEqual({
      'claude-code': 'verified',
      'cursor-cli': 'verified',
      'direct-provider': 'verified',
    });
  });

  it('cannot claim the run loop is verified without evidence', () => {
    // Same rule as an adapter, for the thing adapters do not cover: the seams
    // between them. `verified` here would mean routing, execution, validation,
    // recording and learning were observed in one real pass -- which is a much
    // bigger claim than any single adapter's, so it needs the same proof.
    if (LOOP_VERIFICATION.status === 'verified') {
      expect(LOOP_VERIFICATION.evidence, 'a verified loop must carry evidence').toBeTruthy();
      expect(LOOP_VERIFICATION.evidence?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(LOOP_VERIFICATION.evidence?.toolVersion).toMatch(/\d/);
      expect(LOOP_VERIFICATION.evidence?.note.length).toBeGreaterThan(40);
    } else {
      expect(LOOP_VERIFICATION.howToVerify).toContain('verify:run-loop');
      expect(LOOP_VERIFICATION.limitations.length).toBeGreaterThan(0);
    }
  });

  it('names the tool version in the evidence of anything verified', () => {
    // A date and a note are not enough to reproduce a run. The version of the
    // external tool is what makes the claim checkable a year later.
    for (const entry of ADAPTER_VERIFICATION) {
      if (entry.status !== 'verified' || entry.adapterId === 'fake') continue;
      expect(
        entry.evidence?.toolVersion,
        `${entry.adapterId} evidence has no tool version`,
      ).toMatch(/\d/);
    }
  });

  it('requires evidence before an adapter may be called verified', () => {
    for (const entry of ADAPTER_VERIFICATION) {
      if (entry.status === 'verified') {
        expect(entry.evidence, `${entry.adapterId} claims verified without evidence`).toBeDefined();
        expect(entry.evidence?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(entry.evidence?.note.length).toBeGreaterThan(20);
      } else {
        expect(entry.evidence).toBeUndefined();
      }
    }
  });

  it('tells the user exactly how to verify each adapter', () => {
    for (const entry of ADAPTER_VERIFICATION) {
      expect(entry.howToVerify.length).toBeGreaterThan(10);
      expect(entry.mechanism.length).toBeGreaterThan(10);
    }
  });

  it('records the limitations of each unverified adapter', () => {
    for (const id of ['claude-code', 'cursor-cli', 'direct-provider']) {
      expect(verificationFor(id)?.limitations.length).toBeGreaterThan(0);
    }
  });

  it('states plainly that Claude Code is a wrapper, not an interception', () => {
    const entry = verificationFor('claude-code');
    expect(entry?.mechanism).toContain('documented');
    expect(entry?.limitations.join(' ')).toContain('wrapper');
  });

  it('records the Cursor CLI as verified, with the version it was run against', () => {
    // Was `unavailable` while the tool was not installed. On 2026-09-03 it was
    // installed, signed in, and ran a task to completion.
    const entry = verificationFor('cursor-cli');
    expect(entry?.status).toBe('verified');
    expect(entry?.evidence?.toolVersion).toBe('2026.09.02');
  });
});
