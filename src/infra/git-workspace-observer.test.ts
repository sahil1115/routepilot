/**
 * The observer, against a real git repository.
 *
 * Parsing porcelain output from a fixture string would test the parser and not
 * the assumption underneath it — that `git status --porcelain` says what this
 * code thinks it says. So these create a repository, commit to it, edit it, and
 * read what git actually prints.
 */

import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { NodeCommandRunner } from './node-command-runner.js';
import { GitWorkspaceObserver } from './git-workspace-observer.js';

const dirs: string[] = [];
const runner = new NodeCommandRunner();
const observer = new GitWorkspaceObserver(runner);

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

async function git(cwd: string, ...args: string[]): Promise<void> {
  const outcome = await runner.run({ command: 'git', args, cwd, timeoutMs: 30_000 });
  if (outcome.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${outcome.stderr}`);
}

/** A repository with one committed file, so the tree starts clean. */
async function repository(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'routepilot-observe-'));
  dirs.push(dir);

  await git(dir, 'init', '--initial-branch=main');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test');
  await writeFile(join(dir, 'a.txt'), 'one\n', 'utf8');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-m', 'initial');

  return dir;
}

/** A directory that is not a repository at all. */
async function plainDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'routepilot-plain-'));
  dirs.push(dir);
  return dir;
}

describe('observing a workspace through git', () => {
  it('sees a file edited without any tool reporting it', async () => {
    const dir = await repository();
    const before = await observer.snapshot(dir);
    expect(before).not.toBeNull();

    await writeFile(join(dir, 'a.txt'), 'two\n', 'utf8');

    expect(await observer.changedSince(dir, before!)).toEqual(['a.txt']);
  });

  it('sees a file that was created', async () => {
    const dir = await repository();
    const before = await observer.snapshot(dir);

    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'new.ts'), 'export const a = 1;\n', 'utf8');

    expect(await observer.changedSince(dir, before!)).toEqual(['src/new.ts']);
  });

  it('reports nothing when nothing changed', async () => {
    // The distinction the runner depends on: an empty list is a real answer,
    // and different from not being able to answer.
    const dir = await repository();
    const before = await observer.snapshot(dir);

    expect(await observer.changedSince(dir, before!)).toEqual([]);
  });

  it('reports unknown, not empty, outside a repository', async () => {
    const dir = await plainDirectory();
    // The temporary directory may itself be inside a repository -- a home
    // directory someone ran `git init` in -- and git looks upwards. Stop it at
    // the directory's parent, so this asks about the directory and nothing
    // else. Without it, this passed on such a machine only by timing out.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', tmpdir());

    expect(await observer.snapshot(dir)).toBeNull();
  });

  it('looks only inside the workspace, not the repository around it', async () => {
    const outer = await repository();
    const workspace = join(outer, 'packages', 'app');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'index.ts'), 'export {};\n', 'utf8');
    await writeFile(join(outer, 'elsewhere.txt'), 'not the workspace\n', 'utf8');

    const before = await observer.snapshot(workspace);
    expect([...(before?.entries.keys() ?? [])]).toEqual(['packages/app/index.ts']);

    await writeFile(join(outer, 'a.txt'), 'changed outside\n', 'utf8');
    await writeFile(join(workspace, 'new.ts'), 'export {};\n', 'utf8');

    expect(await observer.changedSince(workspace, before!)).toEqual(['packages/app/new.ts']);
  });

  it('sees a change made against an already dirty tree', async () => {
    // The workspace does not have to start clean. What matters is the
    // difference across the agent's run, not the state it inherited.
    const dir = await repository();
    await writeFile(join(dir, 'a.txt'), 'dirty\n', 'utf8');

    const before = await observer.snapshot(dir);
    await writeFile(join(dir, 'b.txt'), 'new\n', 'utf8');

    expect(await observer.changedSince(dir, before!)).toEqual(['b.txt']);
  });
});
