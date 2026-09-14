/**
 * Where a shell is allowed, and where it is not.
 *
 * `docs/SECURITY.md` promised an absolute rule — "never a command string, never
 * a shell" — and then acceptance criteria arrived needing exactly that, so the
 * rule became false and nothing failed. There was no guard, because until then
 * the rule had no exception to police.
 *
 * The exception is now written down and narrowed to one caller. These tests
 * hold that narrowing, because the dangerous version of this feature is not the
 * shell itself: it is the shell spreading quietly to a second caller.
 *
 * What made the first version dangerous was *how* the escaping was disabled.
 * `NodeCommandRunner` set `windowsVerbatimArguments` whenever a request's argv
 * happened to begin `cmd.exe /d /s /c` — so a security property of the command
 * port depended on an unrelated module's argument formatting, and any future
 * caller that matched the shape would have silently inherited it.
 */

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { CommandRequest } from '../core/ports.js';
import { acceptanceCommands } from './acceptance-commands.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Every TypeScript source file under a directory, tests included. */
async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const found: string[] = [];

  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sourceFiles(path)));
    else if (entry.name.endsWith('.ts')) found.push(path);
  }

  return found;
}

describe('only acceptance criteria may reach a shell', () => {
  it('is the sole caller that asks for pre-quoted arguments', async () => {
    // Asserted against the source across the whole tree: the risk is a second
    // caller appearing, and no behavioural test can see one that does not exist
    // yet. The same shape of guard as `prediction-recording.test.ts` uses for a
    // missing call.
    //
    // Passing an incoming flag onward is not the act being policed -- the
    // validation engine has to thread it from `CheckCommand` to the request --
    // so a line that reads an existing `windowsPreQuoted` is forwarding, and a
    // line that only writes it is originating.
    const originators: string[] = [];

    for (const file of await sourceFiles(join(root, 'src'))) {
      const source = await readFile(file, 'utf8');
      for (const line of source.split('\n')) {
        if (!/windowsPreQuoted:\s*true/.test(line)) continue;
        const forwarding = /(?:command|request|options)\.windowsPreQuoted/.test(line);
        if (!forwarding) originators.push(relative(root, file));
      }
    }

    expect(
      [...new Set(originators)],
      'only acceptance-commands.ts may originate windowsPreQuoted',
    ).toEqual(['src/infra/acceptance-commands.ts'.replaceAll('/', sep)]);
  });

  it('does not infer verbatim arguments from the shape of argv', async () => {
    // The original defect. `cmd.exe /d /s /c` in any request turned escaping
    // off, wherever it came from.
    const source = await readFile(join(root, 'src', 'infra', 'node-command-runner.ts'), 'utf8');

    expect(source).not.toMatch(/request\.args\[\d\]\s*===/);
    expect(source).toContain('request.windowsPreQuoted === true');
  });

  it('never enables a shell implicitly', async () => {
    const source = await readFile(join(root, 'src', 'infra', 'node-command-runner.ts'), 'utf8');

    expect(source).toContain('shell: false');
    expect(source).not.toMatch(/shell:\s*true/);
  });
});

describe('acceptance commands are wrapped for their platform', () => {
  it('marks the Windows form pre-quoted, and nothing else', () => {
    const [wrapped] = acceptanceCommands(['npm run smoke']);

    if (process.platform === 'win32') {
      expect(wrapped?.command).toBe('cmd.exe');
      expect(wrapped?.windowsPreQuoted).toBe(true);
    } else {
      expect(wrapped?.command).toBe('/bin/sh');
      // Off Windows there is no re-quoting to suppress, so the flag must not
      // be set -- it would be a meaningless permission travelling with the
      // request.
      expect(wrapped?.windowsPreQuoted).toBeUndefined();
    }
  });

  it('passes the criterion through as one argument, unmodified', () => {
    // A shell is the point, so metacharacters must survive. This documents
    // that they do, rather than leaving a reader to assume they are escaped.
    const criterion = 'curl -s localhost:3000/health | grep -q ok';
    const [wrapped] = acceptanceCommands([criterion]);

    expect(wrapped?.args.some((arg) => arg.includes(criterion))).toBe(true);
  });

  it('produces one command per configured criterion', () => {
    expect(acceptanceCommands(['a', 'b', 'c'])).toHaveLength(3);
    expect(acceptanceCommands([])).toEqual([]);
  });
});

describe('the command port carries the permission explicitly', () => {
  it('is optional, so every existing caller stays escaped', () => {
    // The safe default has to be the absent one: a request that says nothing
    // must be quoted normally.
    const request: CommandRequest = {
      command: 'npm',
      args: ['run', 'test'],
      cwd: '/workspace',
      timeoutMs: 1000,
    };

    expect(request.windowsPreQuoted).toBeUndefined();
  });
});
