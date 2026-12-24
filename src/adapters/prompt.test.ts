/**
 * The briefing has to reach the agent.
 *
 * `TaskRunner` built a handoff for every escalated attempt, flattened it into
 * `priorAttemptSummary`, and put it on the execution request. Nothing read it.
 * Both CLI adapters and the direct provider sent `request.prompt` alone, so the
 * stronger model was handed the original task and a workspace another model had
 * already edited, with no account of what had been tried. `docs/RUN_LOOP.md`
 * cited a real escalation as proof the handoff worked.
 *
 * It is the project's recurring failure -- built, configured, carried, never
 * consumed -- and a unit test of the builder cannot catch it, because the
 * builder was correct. So one test reads the argv a real adapter constructs,
 * and one reads the source of every adapter to insist the prompt is composed in
 * exactly one place.
 */

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { AgentExecutionRequest } from '../core/types/agent.js';
import { composePrompt } from './prompt.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function request(overrides: Partial<AgentExecutionRequest> = {}): AgentExecutionRequest {
  return {
    requestId: 'handoff',
    prompt: 'Fix the failing session test.',
    workspaceRoot: '/workspace',
    taskType: 'bug-fix',
    requiredCapabilities: {},
    estimatedContextTokens: 1_000,
    ...overrides,
  };
}

describe('composePrompt', () => {
  it('sends the task alone on a first attempt', () => {
    expect(composePrompt(request())).toBe('Fix the failing session test.');
  });

  it('appends the briefing below the task, clearly marked', () => {
    const composed = composePrompt(
      request({ priorAttemptSummary: 'Tried renaming the field. Tests still fail.' }),
    );

    // The task stays first: it is what the user asked for, and an agent given a
    // page of context above it may treat the context as the instruction.
    expect(composed.startsWith('Fix the failing session test.')).toBe(true);
    expect(composed).toContain('Tried renaming the field. Tests still fail.');
    expect(composed).toContain('RoutePilot');
  });

  it('removes credentials a check printed, and keeps the paths it named', () => {
    const composed = composePrompt(
      request({
        prompt: 'Use DB_PASSWORD=as-the-user-typed-it',
        priorAttemptSummary:
          'at /srv/app/src/db.ts:4 DB_PASSWORD=hunter2hunter2 sk-ant-abcdefghijklmnop',
      }),
    );
    expect(composed).toContain('/srv/app/src/db.ts:4');
    expect(composed).not.toMatch(/hunter2|abcdefghijklmnop/);
    // The user's own words are theirs, and are not touched.
    expect(composed).toContain('DB_PASSWORD=as-the-user-typed-it');
  });

  it('treats an empty summary as no summary', () => {
    expect(composePrompt(request({ priorAttemptSummary: '   ' }))).toBe(
      'Fix the failing session test.',
    );
  });
});

describe('every adapter composes its prompt in one place', () => {
  it('names no adapter that reads request.prompt directly', async () => {
    // A source-level guard, because this is a defect of omission: an adapter
    // that never mentions the handoff looks perfectly correct in isolation.
    const offenders: string[] = [];

    async function walk(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(path);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        if (entry.name.endsWith('.test.ts')) continue;
        // The one place allowed to read it. The fake adapter is exempt: it
        // spawns nothing, and its whole job is to record the request it was
        // handed so a test can inspect it.
        if (entry.name === 'prompt.ts') continue;
        if (path.split(/[\\/]/).includes('fake')) continue;

        const source = await readFile(path, 'utf8');
        if (/request\.prompt\b/.test(source)) {
          offenders.push(path.slice(HERE.length + 1));
        }
      }
    }

    await walk(HERE);

    expect(offenders).toEqual([]);
  });
});
