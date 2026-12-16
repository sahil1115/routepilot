/**
 * Observing a workspace through git.
 *
 * `git status --porcelain` lists every tracked modification and every untracked
 * file in one line each, which is exactly the question being asked: what is
 * different now from a moment ago. It is read-only, it costs one process, and
 * it sees changes no tool event describes — an agent editing a file through a
 * shell command reports no path, and the Claude Code adapter is explicit that
 * its `changedFiles` is a lower bound.
 *
 * Arguments are passed as argv, never through a shell, under the same rule as
 * every other spawn in this project (`docs/SECURITY.md`).
 *
 * A workspace that is not a git repository yields `null` — unknown. It is the
 * caller's job to treat that as "assume the workspace was touched", because the
 * alternative reading, "nothing changed", is the one that skips validation.
 */

import type { CommandRunnerPort, WorkspaceObserverPort, WorkspaceSnapshot } from '../core/ports.js';

/** How long the observation may take before it is abandoned. */
const DEFAULT_TIMEOUT_MS = 20_000;

/** Observes a workspace with `git status --porcelain`. */
export class GitWorkspaceObserver implements WorkspaceObserverPort {
  readonly #runner: CommandRunnerPort;
  readonly #timeoutMs: number;

  constructor(runner: CommandRunnerPort, options: { timeoutMs?: number } = {}) {
    this.#runner = runner;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async snapshot(workspaceRoot: string): Promise<WorkspaceSnapshot | null> {
    const entries = await this.#status(workspaceRoot);
    return entries === null ? null : { entries };
  }

  async changedSince(
    workspaceRoot: string,
    snapshot: WorkspaceSnapshot,
  ): Promise<readonly string[] | null> {
    const now = await this.#status(workspaceRoot);
    if (now === null) return null;

    const changed = new Set<string>();
    // Anything whose status differs, in either direction: a file that appeared,
    // one whose modification state changed, and one that was reverted to match
    // HEAD are all evidence the agent touched the workspace.
    for (const [path, state] of now) {
      if (snapshot.entries.get(path) !== state) changed.add(path);
    }
    for (const [path] of snapshot.entries) {
      if (!now.has(path)) changed.add(path);
    }

    return [...changed].sort();
  }

  /** Workspace-relative path to porcelain status code, or null when unobservable. */
  async #status(workspaceRoot: string): Promise<ReadonlyMap<string, string> | null> {
    const outcome = await this.#runner.run({
      command: 'git',
      // `-- .`: the workspace and nothing above it. A workspace inside a much
      // larger repository -- a monorepo package, or a home directory someone
      // ran `git init` in -- would otherwise have that whole repository walked
      // for untracked files, twice per attempt, and report changes elsewhere
      // in it as the agent's.
      args: ['status', '--porcelain', '--untracked-files=all', '--', '.'],
      cwd: workspaceRoot,
      timeoutMs: this.#timeoutMs,
    });

    // Not a repository, git is not installed, or the command was killed. All
    // three are "cannot say", and none of them is "nothing changed".
    if (!outcome.started || outcome.timedOut || outcome.exitCode !== 0) return null;

    const entries = new Map<string, string>();
    for (const line of outcome.stdout.split('\n')) {
      if (line.trim() === '') continue;
      // `XY path`, and for a rename `XY old -> new`. The status codes are two
      // columns wide and the path begins at the fourth character.
      const state = line.slice(0, 2);
      const rest = line.slice(3).trim();
      if (rest === '') continue;
      const path = rest.includes(' -> ') ? (rest.split(' -> ')[1] ?? rest) : rest;
      entries.set(unquote(path), state);
    }

    return entries;
  }
}

/**
 * Undo git's quoting of paths with unusual characters.
 *
 * Left deliberately simple: the quotes are stripped so the path is readable,
 * and any escape sequence inside is left alone rather than half-decoded. The
 * path is used for reporting and for counting, never to open a file.
 */
function unquote(path: string): string {
  return path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
}
