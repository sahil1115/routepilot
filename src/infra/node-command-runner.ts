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

import { execFile } from 'node:child_process';

import {
  isAborted,
  type CommandOutcome,
  type CommandRequest,
  type CommandRunnerPort,
} from '../core/ports.js';
import { killTree } from './kill-tree.js';

/** Maximum bytes captured from stdout and stderr combined. */
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

/** Runs validation commands as real child processes. */
export class NodeCommandRunner implements CommandRunnerPort {
  readonly #maxBuffer: number;

  constructor(maxBuffer: number = DEFAULT_MAX_BUFFER) {
    this.#maxBuffer = maxBuffer;
  }

  run(request: CommandRequest): Promise<CommandOutcome> {
    const { signal } = request;
    // Cancelled before it began. Starting it only to stop it again would let a
    // command that acts quickly act anyway.
    if (isAborted(signal)) {
      return Promise.resolve({
        started: false,
        exitCode: null,
        stdout: '',
        stderr: 'the run was cancelled',
        timedOut: false,
      });
    }

    return new Promise((resolve) => {
      let cancelled = false;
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
          signal?.removeEventListener('abort', cancel);
          if (error === null && !timedOut && !cancelled) {
            resolve({ started: true, exitCode: 0, stdout, stderr, timedOut: false });
            return;
          }

          const failure = (error ??
            new Error(
              cancelled ? 'cancelled' : `timed out after ${String(request.timeoutMs)} ms`,
            )) as Error & {
            code?: number | string;
            killed?: boolean;
            signal?: string | null;
          };
          const killed =
            timedOut || cancelled || failure.killed === true || failure.signal === 'SIGTERM';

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
            // Being cancelled is not running out of time, and is not reported as it.
            timedOut: killed && !cancelled,
          });
        },
      );

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, request.timeoutMs);

      const cancel = (): void => {
        cancelled = true;
        killTree(child);
      };
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
}
