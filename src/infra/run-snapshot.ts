/**
 * What a run changed, kept so it can be put back (`routepilot undo`).
 *
 * A run hands a coding agent write access to a workspace, and agents do break
 * things they were not asked to touch. `git checkout` cannot undo that without
 * also discarding whatever the user had not committed yet, and RoutePilot never
 * commits (principle 13). So before a run starts, the content of every file
 * that already differs from HEAD is saved; afterwards, every file that differs
 * from that starting point is recorded with its content before and after.
 *
 * Contents live in git's own object store as blobs -- `git hash-object -w` --
 * which changes no branch, index, ref or working file. The record of a run
 * lives beside them, in `.git/routepilot/runs.jsonl`, so it needs no telemetry
 * and leaves the repository when the repository does.
 *
 * Undo restores a file only if it still holds exactly what the run left in it.
 * Anything edited since is the user's, and is never overwritten unasked.
 *
 * Every git call is `execFile` with an argument array and no shell
 * (spec section 51).
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile, lstat, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

/** Files larger than this are not saved, and a change to one cannot be undone. */
export const MAX_SNAPSHOT_FILE_BYTES = 20 * 1024 * 1024;

/** How many runs are kept per repository. Older ones are forgotten. */
export const MAX_RECORDED_RUNS = 20;

/** Arguments per `hash-object` call, well under Windows' command-line limit. */
const PATHS_PER_CALL = 200;

/** A file's content, as a blob id, or null where the file did not exist. */
export type Content = string | null;

/** One file a run changed. Paths are relative to the repository root. */
export interface FileChange {
  readonly path: string;
  readonly before: Content;
  readonly after: Content;
}

/** The state captured before a run. */
export interface RunBaseline {
  readonly repositoryRoot: string;
  /** The workspace, relative to the repository root, with `/` separators. */
  readonly prefix: string;
  readonly head: string | null;
  /** Content of each file that already differed from HEAD. */
  readonly dirty: ReadonlyMap<string, Content>;
  /** Changed paths that could not be saved: too large, or not a plain file. */
  readonly oversized: readonly string[];
  /**
   * Repository-relative paths never recorded, nor restored: RoutePilot's own
   * files, such as a telemetry store kept inside the workspace. Undoing a run
   * must not roll back the record of that run.
   */
  readonly excluded: readonly string[];
}

/** What a run did, recorded so that it can be undone. */
export interface RunRecord {
  readonly requestId: string;
  readonly recordedAt: number;
  readonly prefix: string;
  readonly headBefore: string | null;
  readonly headAfter: string | null;
  readonly outcome: string;
  readonly models: readonly string[];
  readonly changes: readonly FileChange[];
  /** Files the run changed that could not be saved, so cannot be restored. */
  readonly unrestorable: readonly string[];
  /** Set once undone. */
  readonly undoneAt: number | null;
}

/** Where a file stands now, relative to a recorded change. */
export type UndoState = 'restorable' | 'already-undone' | 'edited-since';

/** The plan for undoing one run, before anything is written. */
export interface UndoPlan {
  readonly record: RunRecord;
  readonly files: readonly (FileChange & { readonly state: UndoState })[];
}

/** What an undo did. */
export interface UndoResult {
  readonly restored: readonly string[];
  readonly removed: readonly string[];
  /** Overwritten under `force`: path and the blob holding what was there. */
  readonly overwritten: readonly { readonly path: string; readonly savedAs: string }[];
}

/** Thrown when undo cannot proceed. The message is written for the user. */
export class UndoError extends Error {
  override readonly name = 'UndoError';
}

/**
 * Capture the workspace before a run. Null when it is not in a repository, or
 * git cannot be read -- the run goes ahead, and simply cannot be undone.
 */
export async function captureBaseline(
  workspaceRoot: string,
  options: { readonly exclude?: readonly string[] } = {},
): Promise<RunBaseline | null> {
  const repositoryRoot = await locateRepository(workspaceRoot);
  if (repositoryRoot === null) return null;

  const prefix = toPosix(relative(repositoryRoot, resolve(workspaceRoot)));
  const excluded = (options.exclude ?? [])
    .map((path) => relative(repositoryRoot, resolve(path)))
    .filter((path) => path !== '' && path !== '..' && !path.startsWith(`..${sep}`))
    .filter((path) => !isAbsolute(path))
    .map(toPosix);
  const head = await readHead(repositoryRoot);
  const changed = await statusPaths(repositoryRoot, prefix);
  if (changed === null) return null;

  const { contents, oversized } = await saveContents(
    repositoryRoot,
    withoutExcluded(changed, excluded),
  );
  return { repositoryRoot, prefix, head, dirty: contents, oversized, excluded };
}

function withoutExcluded(paths: readonly string[], excluded: readonly string[]): string[] {
  return paths.filter(
    (path) => !excluded.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)),
  );
}

/**
 * Work out what the run changed and record it beside the repository.
 *
 * Returns the record, or null when nothing changed.
 */
export async function recordRunChanges(
  baseline: RunBaseline,
  run: {
    readonly requestId: string;
    readonly outcome: string;
    readonly models: readonly string[];
  },
  now: number = Date.now(),
): Promise<RunRecord | null> {
  const root = baseline.repositoryRoot;
  const headAfter = await readHead(root);
  const dirtyAfter = await statusPaths(root, baseline.prefix);
  if (dirtyAfter === null) throw new UndoError('git status could not be read after the run');

  // A file can change and become clean again by being committed, so a commit
  // made during the run widens the set to everything that commit touched.
  const committed =
    headAfter !== null && headAfter !== baseline.head
      ? await committedPaths(root, baseline.head, headAfter, baseline.prefix)
      : [];

  const candidates = withoutExcluded(
    [...new Set([...baseline.dirty.keys(), ...baseline.oversized, ...dirtyAfter, ...committed])],
    baseline.excluded,
  ).sort();

  const { contents: after, oversized: tooLargeAfter } = await saveContents(root, candidates);
  const before = await contentsBefore(root, baseline, candidates);

  const changes: FileChange[] = [];
  const unrestorable = new Set<string>();
  for (const path of candidates) {
    if (baseline.oversized.includes(path) || tooLargeAfter.includes(path)) {
      unrestorable.add(path);
      continue;
    }
    const was = before.get(path) ?? null;
    const now = after.get(path) ?? null;
    if (was !== now) changes.push({ path, before: was, after: now });
  }

  if (changes.length === 0 && unrestorable.size === 0) return null;

  const record: RunRecord = {
    requestId: run.requestId,
    recordedAt: now,
    prefix: baseline.prefix,
    headBefore: baseline.head,
    headAfter,
    outcome: run.outcome,
    models: run.models,
    changes,
    unrestorable: [...unrestorable],
    undoneAt: null,
  };
  const records = await loadRecords(root);
  await saveRecords(root, [...records, record].slice(-MAX_RECORDED_RUNS));
  return record;
}

/** Recorded runs for the repository containing a workspace, newest first. */
export async function listRuns(workspaceRoot: string): Promise<readonly RunRecord[]> {
  const root = await locateRepository(workspaceRoot);
  if (root === null) throw new UndoError(`${workspaceRoot} is not inside a git repository`);
  return [...(await loadRecords(root))].reverse();
}

/**
 * Decide what undoing a run would do, writing nothing.
 *
 * With no id, the most recent run. Its being already undone is reported rather
 * than silently moving on to an older one: undoing two runs because one was
 * asked for is not a mistake to make quietly.
 */
export async function planUndo(workspaceRoot: string, requestId?: string): Promise<UndoPlan> {
  const root = await locateRepository(workspaceRoot);
  if (root === null) throw new UndoError(`${workspaceRoot} is not inside a git repository`);

  const records = await loadRecords(root);
  const record =
    requestId === undefined
      ? records.at(-1)
      : records.find((entry) => entry.requestId === requestId);
  if (record === undefined) {
    throw new UndoError(
      requestId === undefined
        ? 'no run has been recorded in this repository, so there is nothing to undo'
        : `no recorded run is called "${requestId}". See: routepilot undo --list`,
    );
  }

  const current = await currentContents(root, record.changes);
  return {
    record,
    files: record.changes.map((change) => {
      const now = current.get(change.path) ?? null;
      const state: UndoState =
        now === change.after
          ? 'restorable'
          : now === change.before
            ? 'already-undone'
            : 'edited-since';
      return { ...change, state };
    }),
  };
}

/**
 * Put every file back as it was before the run.
 *
 * All or nothing: if any file was edited since the run, nothing is written
 * unless `force` is given, and then what was there is saved first and named in
 * the result. Every blob is read before the first file is written, so a missing
 * one stops the undo before it has changed anything.
 */
export async function applyUndo(
  workspaceRoot: string,
  plan: UndoPlan,
  options: { readonly force?: boolean; readonly now?: number } = {},
): Promise<UndoResult> {
  const root = await locateRepository(workspaceRoot);
  if (root === null) throw new UndoError(`${workspaceRoot} is not inside a git repository`);

  const edited = plan.files.filter((file) => file.state === 'edited-since');
  if (edited.length > 0 && options.force !== true) {
    throw new UndoError(
      `${String(edited.length)} file(s) changed again after the run, so undoing it would ` +
        `discard that work: ${edited.map((file) => file.path).join(', ')}. ` +
        'Nothing was changed. Pass --force to restore them anyway; what is there now is saved first.',
    );
  }

  const pending = plan.files.filter((file) => file.state !== 'already-undone');
  const contents = new Map<string, Buffer>();
  for (const file of pending) {
    if (file.before === null) continue;
    const bytes = await readBlob(root, file.before, file.path);
    if (bytes === null) {
      throw new UndoError(
        `the saved content of ${file.path} is no longer in the repository ` +
          '(git removes unreferenced objects after about two weeks). Nothing was changed.',
      );
    }
    contents.set(file.path, bytes);
  }

  const overwritten: { path: string; savedAs: string }[] = [];
  for (const file of edited) {
    const saved = (await saveContents(root, [file.path])).contents.get(file.path) ?? null;
    if (saved !== null) overwritten.push({ path: file.path, savedAs: saved });
  }

  const restored: string[] = [];
  const removed: string[] = [];
  for (const file of pending) {
    const target = within(root, file.path);
    const bytes = contents.get(file.path);
    if (bytes === undefined) {
      await rm(target, { force: true });
      removed.push(file.path);
    } else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
      restored.push(file.path);
    }
  }

  const records = await loadRecords(root);
  await saveRecords(
    root,
    records.map((entry) =>
      entry.requestId === plan.record.requestId
        ? { ...entry, undoneAt: options.now ?? Date.now() }
        : entry,
    ),
  );

  return { restored, removed, overwritten };
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

async function locateRepository(workspaceRoot: string): Promise<string | null> {
  const output = await git(resolve(workspaceRoot), ['rev-parse', '--show-toplevel']);
  const root = output?.toString('utf8').trim() ?? '';
  return root === '' ? null : normalize(root);
}

async function readHead(root: string): Promise<string | null> {
  const output = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const head = output?.toString('utf8').trim() ?? '';
  return head === '' ? null : head;
}

/**
 * Every path under the workspace that differs from HEAD, staged or not.
 *
 * `-z` so unusual names arrive unquoted, `--no-renames` so a rename is a
 * deletion and an addition, and `-- prefix` so a workspace inside a much larger
 * repository -- a monorepo package, or a home directory someone ran `git init`
 * in -- does not have that whole repository walked.
 */
async function statusPaths(root: string, prefix: string): Promise<string[] | null> {
  const output = await git(root, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--no-renames',
    '--',
    prefix === '' ? '.' : prefix,
  ]);
  if (output === null) return null;
  return output
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(3));
}

async function committedPaths(
  root: string,
  from: string | null,
  to: string,
  prefix: string,
): Promise<string[]> {
  // An unborn branch has no first commit to compare with: everything the new
  // commit holds is new.
  const args =
    from === null
      ? ['ls-tree', '-r', '-z', '--name-only', to, '--', prefix === '' ? '.' : prefix]
      : ['diff', '--name-only', '-z', '--no-renames', from, to, '--', prefix === '' ? '.' : prefix];
  const output = await git(root, args);
  return output === null ? [] : output.toString('utf8').split('\0').filter(Boolean);
}

/**
 * Write each existing file's content to the object store, returning blob ids.
 * A path that does not exist maps to null.
 */
async function saveContents(
  root: string,
  paths: readonly string[],
  write = true,
): Promise<{ contents: Map<string, Content>; oversized: string[] }> {
  const contents = new Map<string, Content>();
  const oversized: string[] = [];
  const present: string[] = [];

  for (const path of paths) {
    const info = await lstat(within(root, path)).catch(() => null);
    if (info === null) contents.set(path, null);
    else if (!info.isFile()) oversized.push(path);
    else if (info.size > MAX_SNAPSHOT_FILE_BYTES) oversized.push(path);
    else present.push(path);
  }

  for (let start = 0; start < present.length; start += PATHS_PER_CALL) {
    const chunk = present.slice(start, start + PATHS_PER_CALL);
    const output = await git(root, [
      'hash-object',
      ...(write ? ['-w'] : []),
      // Through the same filters `git add` would apply, so a file reads the
      // same as its committed version whatever line endings it has on disk.
      '--',
      ...chunk,
    ]);
    if (output === null) throw new UndoError('git could not read the changed files');
    const ids = output.toString('utf8').trim().split(/\r?\n/);
    chunk.forEach((path, index) => contents.set(path, ids[index] ?? null));
  }

  return { contents, oversized };
}

/** What each candidate held before the run: saved if it was dirty, else HEAD. */
async function contentsBefore(
  root: string,
  baseline: RunBaseline,
  paths: readonly string[],
): Promise<Map<string, Content>> {
  const before = new Map<string, Content>();
  const clean: string[] = [];
  for (const path of paths) {
    if (baseline.dirty.has(path)) before.set(path, baseline.dirty.get(path) ?? null);
    else clean.push(path);
  }

  for (const path of clean) before.set(path, null);
  if (baseline.head === null || clean.length === 0) return before;

  for (let start = 0; start < clean.length; start += PATHS_PER_CALL) {
    const chunk = clean.slice(start, start + PATHS_PER_CALL);
    const output = await git(root, ['ls-tree', '-z', baseline.head, '--', ...chunk]);
    if (output === null) throw new UndoError('git could not read the files as they were');
    for (const entry of output.toString('utf8').split('\0')) {
      // `<mode> blob <id>\t<path>`
      const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(entry);
      if (match?.[1] !== undefined && match[2] !== undefined) before.set(match[2], match[1]);
    }
  }
  return before;
}

/** What each recorded file holds now, without writing anything. */
async function currentContents(
  root: string,
  changes: readonly FileChange[],
): Promise<Map<string, Content>> {
  return (
    await saveContents(
      root,
      changes.map((change) => change.path),
      false,
    )
  ).contents;
}

/** A blob as it belongs on disk at `path`: line endings and filters applied. */
async function readBlob(root: string, id: string, path: string): Promise<Buffer | null> {
  return git(root, ['cat-file', '--filters', `--path=${path}`, id]);
}

/** Run git, returning raw stdout, or null on any failure. */
function git(cwd: string, args: readonly string[]): Promise<Buffer | null> {
  return new Promise((done) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        encoding: 'buffer',
        maxBuffer: 2 * MAX_SNAPSHOT_FILE_BYTES,
        timeout: 60_000,
        windowsHide: true,
        shell: false,
      },
      (error, stdout) => {
        done(error === null ? stdout : null);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

async function recordPath(root: string): Promise<string> {
  // `--git-path` rather than `<root>/.git`: in a linked worktree `.git` is a
  // file, and the real directory is elsewhere.
  const output = await git(root, ['rev-parse', '--git-path', 'routepilot/runs.jsonl']);
  const path = output?.toString('utf8').trim() ?? '';
  if (path === '') throw new UndoError('could not locate the repository’s git directory');
  return isAbsolute(path) ? path : join(root, path);
}

async function loadRecords(root: string): Promise<RunRecord[]> {
  const raw = await readFile(await recordPath(root), 'utf8').catch(() => '');
  const records: RunRecord[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line) as RunRecord;
      // A record names files to write. One that points outside the repository
      // is not acted on, whoever wrote it.
      if (parsed.changes.every((change) => isInside(root, change.path))) records.push(parsed);
    } catch {
      // A damaged line is skipped, not fatal: the others are still good.
    }
  }
  return records;
}

async function saveRecords(root: string, records: readonly RunRecord[]): Promise<void> {
  const path = await recordPath(root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
}

/** A repository-relative path, resolved, refusing anything that escapes. */
function within(root: string, path: string): string {
  if (!isInside(root, path)) throw new UndoError(`refusing a path outside the repository: ${path}`);
  return resolve(root, path);
}

function isInside(root: string, path: string): boolean {
  if (typeof path !== 'string' || path === '' || isAbsolute(path)) return false;
  const target = relative(root, resolve(root, path));
  return target !== '' && target !== '..' && !target.startsWith(`..${sep}`) && !isAbsolute(target);
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}
