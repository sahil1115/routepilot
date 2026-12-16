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

/**
 * Stop a command and everything it started.
 *
 * On Windows, killing the process that was spawned is often not enough to stop
 * the work. `git` there is Git for Windows' `cmd\git.exe`, a launcher that runs
 * the real `git.exe` as its child; `npm` and test runners start trees of their
 * own. Killing only the top leaves the rest running, and still holding the
 * output pipes, so the command neither stops nor reports that it has: a
 * `git status` that timed out went on scanning, with nothing left to stop it.
 * `taskkill /T` ends the whole tree.
 *
 * Elsewhere the process is sent SIGTERM, as `execFile`'s own timeout did.
 */
function killTree(child: ChildProcess): void {
  if (process.platform !== 'win32' || child.pid === undefined) {
    child.kill('SIGTERM');
    return;
  }
  execFile(
    'taskkill',
    ['/pid', String(child.pid), '/T', '/F'],
    { windowsHide: true, shell: false },
    (error) => {
      // taskkill missing or refused: the direct child at least.
      if (error !== null) child.kill();
    },
  );
}
