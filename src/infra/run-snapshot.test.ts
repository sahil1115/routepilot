/**
 * Undoing a run, against real git repositories.
 *
 * The property that matters most is what undo leaves alone: the user's own
 * uncommitted work, before the run and since it.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import {
  applyUndo,
  captureBaseline,
  listRuns,
  planUndo,
  recordRunChanges,
  UndoError,
} from './run-snapshot.js';

const exec = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

async function git(dir: string, ...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd: dir })).stdout;
}

/** A repository with two committed files and `extra` git config applied first. */
async function repository(extra: readonly string[][] = []): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'routepilot-undo-'));
  dirs.push(dir);
  await git(dir, 'init', '--quiet');
  await git(dir, 'config', 'user.email', 'test@example.invalid');
  await git(dir, 'config', 'user.name', 'Test');
  await git(dir, 'config', 'core.autocrlf', 'false');
  for (const args of extra) await git(dir, ...args);
  await writeFile(join(dir, 'a.ts'), 'export const a = 1;\n');
  await writeFile(join(dir, 'b.ts'), 'export const b = 1;\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '--quiet', '-m', 'initial');
  return dir;
}

const read = (dir: string, path: string) => readFile(join(dir, path), 'utf8').catch(() => null);

/** Capture, let `agent` act, record. */
async function run(dir: string, agent: () => Promise<void>, id = 'run-1') {
  const baseline = await captureBaseline(dir);
  if (baseline === null) throw new Error('not captured');
  await agent();
  return recordRunChanges(baseline, { requestId: id, outcome: 'failed', models: ['m'] });
}

describe('undoing a run', () => {
  it('restores what it edited, removes what it created and returns what it deleted', async () => {
    const dir = await repository();
    const record = await run(dir, async () => {
      await writeFile(join(dir, 'a.ts'), 'broken\n');
      await rm(join(dir, 'b.ts'));
      await mkdir(join(dir, 'new'));
      await writeFile(join(dir, 'new', 'c.ts'), 'created\n');
    });
    expect(record?.changes.map((change) => change.path)).toEqual(['a.ts', 'b.ts', 'new/c.ts']);

    const result = await applyUndo(dir, await planUndo(dir));

    expect(result.removed).toEqual(['new/c.ts']);
    expect(await read(dir, 'a.ts')).toBe('export const a = 1;\n');
    expect(await read(dir, 'b.ts')).toBe('export const b = 1;\n');
    expect(await read(dir, 'new/c.ts')).toBeNull();
    expect(await git(dir, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  });

  it('keeps the user’s uncommitted work from before the run', async () => {
    const dir = await repository();
    await writeFile(join(dir, 'a.ts'), 'mine, not committed\n');
    await writeFile(join(dir, 'notes.md'), 'my notes\n');

    await run(dir, async () => {
      await writeFile(join(dir, 'a.ts'), 'the agent rewrote it\n');
      await writeFile(join(dir, 'b.ts'), 'and broke this\n');
    });
    await applyUndo(dir, await planUndo(dir));

    expect(await read(dir, 'a.ts')).toBe('mine, not committed\n');
    expect(await read(dir, 'notes.md')).toBe('my notes\n');
    expect(await read(dir, 'b.ts')).toBe('export const b = 1;\n');
  });

  it('records nothing when the run changed nothing', async () => {
    const dir = await repository();
    await writeFile(join(dir, 'a.ts'), 'dirty before\n');
    expect(await run(dir, () => Promise.resolve())).toBeNull();
    await expect(planUndo(dir)).rejects.toThrow(/nothing to undo/);
  });

  it('round-trips binary content and Windows line endings exactly', async () => {
    const dir = await repository([['config', 'core.autocrlf', 'true']]);
    const bytes = Buffer.from([0, 1, 2, 255, 13, 10, 0, 254]);
    await writeFile(join(dir, 'blob.bin'), bytes);
    await writeFile(join(dir, 'crlf.txt'), 'one\r\ntwo\r\n');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '--quiet', '-m', 'more');

    await run(dir, async () => {
      await writeFile(join(dir, 'blob.bin'), Buffer.from([9, 9, 9]));
      await writeFile(join(dir, 'crlf.txt'), 'changed\r\n');
    });
    await applyUndo(dir, await planUndo(dir));

    expect(await readFile(join(dir, 'blob.bin'))).toEqual(bytes);
    expect(await read(dir, 'crlf.txt')).toBe('one\r\ntwo\r\n');
    expect(await git(dir, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  });
});

describe('what undo will not overwrite', () => {
  it('refuses, changing nothing, when a file was edited after the run', async () => {
    const dir = await repository();
    await run(dir, async () => {
      await writeFile(join(dir, 'a.ts'), 'agent\n');
      await writeFile(join(dir, 'b.ts'), 'agent\n');
    });
    await writeFile(join(dir, 'a.ts'), 'I fixed it by hand\n');

    const plan = await planUndo(dir);
    expect(plan.files.map((file) => file.state)).toEqual(['edited-since', 'restorable']);
    await expect(applyUndo(dir, plan)).rejects.toThrow(UndoError);

    expect(await read(dir, 'a.ts')).toBe('I fixed it by hand\n');
    expect(await read(dir, 'b.ts')).toBe('agent\n');
  });

  it('under force, saves the later edit where it can be recovered', async () => {
    const dir = await repository();
    await run(dir, async () => writeFile(join(dir, 'a.ts'), 'agent\n'));
    await writeFile(join(dir, 'a.ts'), 'I fixed it by hand\n');

    const result = await applyUndo(dir, await planUndo(dir), { force: true });

    expect(await read(dir, 'a.ts')).toBe('export const a = 1;\n');
    const saved = result.overwritten[0]?.savedAs ?? '';
    expect(await git(dir, 'cat-file', '-p', saved)).toBe('I fixed it by hand\n');
  });

  it('stops before writing anything when saved content has gone', async () => {
    const dir = await repository();
    await run(dir, async () => {
      await writeFile(join(dir, 'a.ts'), 'agent\n');
      await writeFile(join(dir, 'b.ts'), 'agent\n');
    });
    const plan = await planUndo(dir);
    const missing = {
      ...plan,
      files: plan.files.map((file, index) =>
        index === 1 ? { ...file, before: '0123456789abcdef0123456789abcdef01234567' } : file,
      ),
    };

    await expect(applyUndo(dir, missing)).rejects.toThrow(/no longer in the repository/);
    expect(await read(dir, 'a.ts')).toBe('agent\n');
  });

  it('ignores a record that names a file outside the repository', async () => {
    const dir = await repository();
    await mkdir(join(dir, '.git', 'routepilot'), { recursive: true });
    const hostile = {
      requestId: 'run-evil',
      recordedAt: 0,
      prefix: '',
      headBefore: null,
      headAfter: null,
      outcome: 'failed',
      models: [],
      changes: [{ path: '../outside.txt', before: null, after: null }],
      unrestorable: [],
      undoneAt: null,
    };
    await writeFile(join(dir, '.git', 'routepilot', 'runs.jsonl'), `${JSON.stringify(hostile)}\n`);

    expect(await listRuns(dir)).toEqual([]);
  });
});

describe('the run as a whole', () => {
  it('says when the agent committed, and still restores the files', async () => {
    const dir = await repository();
    const record = await run(dir, async () => {
      await writeFile(join(dir, 'a.ts'), 'committed by the agent\n');
      await git(dir, 'commit', '--quiet', '-am', 'agent');
    });
    expect(record?.headAfter).not.toBe(record?.headBefore);

    await applyUndo(dir, await planUndo(dir));
    expect(await read(dir, 'a.ts')).toBe('export const a = 1;\n');
  });

  it('only looks inside the workspace, not the rest of the repository', async () => {
    const dir = await repository();
    await mkdir(join(dir, 'pkg'));
    const record = await run(join(dir, 'pkg'), async () => {
      await writeFile(join(dir, 'pkg', 'inside.ts'), 'x\n');
      await writeFile(join(dir, 'outside.ts'), 'y\n');
    });
    expect(record?.changes.map((change) => change.path)).toEqual(['pkg/inside.ts']);
  });

  it('says a run is already undone rather than undoing an older one', async () => {
    const dir = await repository();
    await run(dir, async () => writeFile(join(dir, 'a.ts'), 'first\n'), 'run-1');
    await run(dir, async () => writeFile(join(dir, 'b.ts'), 'second\n'), 'run-2');

    await applyUndo(dir, await planUndo(dir));
    const again = await planUndo(dir);

    expect(again.record.requestId).toBe('run-2');
    expect(again.files.every((file) => file.state === 'already-undone')).toBe(true);
    expect(await read(dir, 'a.ts')).toBe('first\n');
    expect((await listRuns(dir)).map((entry) => entry.undoneAt === null)).toEqual([false, true]);
  });

  it('declines to capture outside a repository, rather than failing the run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'routepilot-norepo-'));
    dirs.push(dir);
    // The temporary directory may sit inside some other repository; asking from
    // a path that does not exist is unambiguous.
    expect(await captureBaseline(join(dir, 'missing'))).toBeNull();
  });
});

describe('RoutePilot’s own files', () => {
  it('are neither recorded nor rolled back', async () => {
    const dir = await repository();
    const store = join(dir, 'telemetry');
    await mkdir(store);
    await writeFile(join(store, 'routepilot.db'), 'before\n');

    const baseline = await captureBaseline(dir, { exclude: [store] });
    if (baseline === null) throw new Error('not captured');
    await writeFile(join(store, 'routepilot.db'), 'the run was recorded here\n');
    await writeFile(join(dir, 'a.ts'), 'agent\n');
    const record = await recordRunChanges(baseline, { requestId: 'r', outcome: 'ok', models: [] });

    expect(record?.changes.map((change) => change.path)).toEqual(['a.ts']);
    await applyUndo(dir, await planUndo(dir));
    expect(await read(dir, 'telemetry/routepilot.db')).toBe('the run was recorded here\n');
  });
});
