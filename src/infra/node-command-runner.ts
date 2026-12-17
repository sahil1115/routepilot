/**
 * Node implementation of {@link CommandRunnerPort}.
 *
 * Uses `execFile` with an argument array and `shell: false`, so a repository
 * path or script name containing shell metacharacters cannot inject a command
 * (spec section 51).
 *
 * Validation commands only need an exit code and captured output — there is no
 * streaming requirement — so this is deliberately simpler than the adapters'
 * streaming process runner rather than sharing it.
 */

import { execFile, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';

import type { CommandOutcome, CommandRequest, CommandRunnerPort } from '../core/ports.js';

/** Maximum bytes captured from stdout and stderr combined. */
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

/** Runs validation commands as real child processes. */
export class NodeCommandRunner implements CommandRunnerPort {
  readonly #maxBuffer: number;

  constructor(maxBuffer: number = DEFAULT_MAX_BUFFER) {
    this.#maxBuffer = maxBuffer;
  }

  run(request: CommandRequest): Promise<CommandOutcome> {
    return new Promise((resolve) => {
      // The timeout is kept here rather than handed to `execFile`, whose own
      // kills only the process it started. See `killTree`.
      let timedOut = false;
      const child = execFile(
        request.command,
        [...request.args],
        {
          cwd: request.cwd,
          maxBuffer: this.#maxBuffer,
          windowsHide: true,
          // No implicit shell, ever. Arguments stay arguments.
          shell: false,
          // The one exception, and it is the caller's to ask for: a request
          // that has already quoted its own command line says so explicitly.
          // See `CommandRequest.windowsPreQuoted` for why this is not inferred
          // from the shape of `args`.
          windowsVerbatimArguments: request.windowsPreQuoted === true,
        },
        (error, stdout, stderr) => {
          clearTimeout(timer);
          if (error === null && !timedOut) {
            resolve({ started: true, exitCode: 0, stdout, stderr, timedOut: false });
            return;
          }

          const failure = (error ??
            new Error(`timed out after ${String(request.timeoutMs)} ms`)) as Error & {
            code?: number | string;
            killed?: boolean;
            signal?: string | null;
          };
          const killed = timedOut || failure.killed === true || failure.signal === 'SIGTERM';

          // A string `code` (ENOENT, EINVAL) means the process never started;
          // a numeric one means it ran and exited non-zero.
          const started = typeof failure.code !== 'string';

          resolve({
            started,
            // A command that was killed did not exit with a verdict of its own,
            // whatever code the kill left behind.
            exitCode: !killed && typeof failure.code === 'number' ? failure.code : null,
            stdout,
            stderr: stderr === '' ? failure.message : stderr,
            timedOut: killed,
          });
        },
      );

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, request.timeoutMs);
    });
  }
}

/** How long a process told to stop has before it is killed outright. */
const KILL_GRACE_MS = 2_000;

/**
 * Stop a command and everything it started.
 *
 * Killing only the process that was spawned is often not enough to stop the
 * work. `npm`, test runners and build tools start trees of their own, and on
 * Windows `git` itself is Git for Windows' `cmd\git.exe`, a launcher that runs
 * the real `git.exe` as its child. Killing only the top leaves the rest running,
 * and still holding the output pipes, so the command neither stops nor reports
 * that it has: a `git status` that timed out went on scanning, with nothing
 * left to stop it.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    child.kill('SIGTERM');
    return;
  }
  if (process.platform === 'win32') {
    // `taskkill /T` ends the whole tree.
    execFile(
      'taskkill',
      ['/pid', String(pid), '/T', '/F'],
      { windowsHide: true, shell: false },
      (error) => {
        // taskkill missing or refused: the direct child at least.
        if (error !== null) child.kill();
      },
    );
    return;
  }
  void killPosixTree(pid);
}

/**
 * The POSIX tree kill.
 *
 * Not a process group. A command started in a group of its own would no longer
 * be in the terminal's foreground group, so Ctrl-C would stop RoutePilot and
 * leave the command running -- the very thing this is for. Instead the tree is
 * found from the process table: the command is paused first, so it cannot
 * start anything between being listed and being stopped; everything under it
 * is listed; all of it is sent SIGTERM and resumed, so a process that handles
 * the signal can clean up; and whatever is still there after a grace period is
 * sent SIGKILL.
 *
 * A process that has already left the tree -- one whose parent exited, or that
 * made itself a daemon -- cannot be found this way and is not stopped.
 */
async function killPosixTree(root: number): Promise<void> {
  signal(root, 'SIGSTOP');
  const tree = [root, ...(await descendantsOf(root))];

  for (const pid of tree) signal(pid, 'SIGTERM');
  for (const pid of tree) signal(pid, 'SIGCONT');

  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline && tree.some(isAlive)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (const pid of tree.filter(isAlive)) signal(pid, 'SIGKILL');
}

/** Every process descended from `root`, from the process table. */
async function descendantsOf(root: number): Promise<number[]> {
  const table = (await fromPs()) ?? (await fromProc());
  if (table === null) return [];

  const children = new Map<number, number[]>();
  for (const [pid, parent] of table) {
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const found: number[] = [];
  const pending = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const pid of children.get(next) ?? []) {
      if (pid === root || found.includes(pid)) continue;
      found.push(pid);
      pending.push(pid);
    }
  }
  return found;
}

/** `[pid, parent]` pairs from `ps`, as found on Linux and macOS alike. */
function fromPs(): Promise<[number, number][] | null> {
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=', '-o', 'ppid='],
      { shell: false, timeout: 5_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          resolve(null);
          return;
        }
        const pairs: [number, number][] = [];
        for (const line of stdout.split('\n')) {
          const [pid, parent] = line.trim().split(/\s+/).map(Number);
          if (Number.isInteger(pid) && Number.isInteger(parent)) {
            pairs.push([pid as number, parent as number]);
          }
        }
        resolve(pairs);
      },
    );
  });
}

/** `[pid, parent]` pairs from `/proc`, for a Linux without `ps`. */
async function fromProc(): Promise<[number, number][] | null> {
  if (process.platform !== 'linux') return null;
  const { readdir, readFile } = await import('node:fs/promises');
  const entries = await readdir('/proc').catch(() => null);
  if (entries === null) return null;

  const pairs: [number, number][] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    // `pid (comm) state ppid ...`: the name may hold spaces and parentheses,
    // so the fields are read after the last `)`.
    const stat = await readFile(`/proc/${entry}/stat`, 'utf8').catch(() => null);
    const parent = Number(stat?.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    if (Number.isInteger(parent)) pairs.push([Number(entry), parent]);
  }
  return pairs;
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone, or not ours to signal.
  }
}

/**
 * Whether a process is still running. A zombie -- exited, not yet reaped by its
 * parent -- still answers a signal, but has stopped, so on Linux, where it can
 * be told apart, it counts as gone.
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') return true;
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}
