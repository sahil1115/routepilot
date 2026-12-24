/**
 * Ctrl-C, while something is running.
 *
 * Left alone, an interruption ends RoutePilot where it stands: what the agent
 * changed is never recorded and so cannot be undone, the budget goes on holding
 * the run's projected cost, and nothing makes sure that everything the agent
 * started has stopped. Here it asks the run to stop instead, and the run
 * finishes by reporting itself.
 */

import { EXIT_CANCELLED } from './exit-codes.js';

/**
 * What asks a program to stop: Ctrl-C, a service manager or `kill`, the
 * terminal being closed, and Ctrl-Break on Windows.
 */
const SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];

/**
 * How soon a repeat is taken for the same request.
 *
 * Under `npm run` or `npx` one Ctrl-C arrives twice, once from the terminal and
 * once passed on by npm. Taking the second for impatience would quit at once,
 * every time, which is what this exists to avoid.
 */
const REPEAT_WINDOW_MS = 500;

/** The part of `process` this needs. Injected by tests. */
export interface InterruptSource {
  on(event: NodeJS.Signals, listener: () => void): unknown;
  removeListener(event: NodeJS.Signals, listener: () => void): unknown;
}

/** Options for {@link onProcessInterrupt}. */
export interface InterruptOptions {
  readonly source?: InterruptSource | undefined;
  readonly quit?: (() => void) | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Call `handler` on the first interruption, and quit on a later one.
 *
 * Returns a function that hands interruptions back to the default behaviour.
 */
export function onProcessInterrupt(
  handler: () => void,
  options: InterruptOptions = {},
): () => void {
  const source = options.source ?? process;
  const now = options.now ?? Date.now;
  const quit = options.quit ?? (() => process.exit(EXIT_CANCELLED));
  let first: number | null = null;

  const listener = (): void => {
    if (first === null) {
      first = now();
      handler();
    } else if (now() - first >= REPEAT_WINDOW_MS) {
      quit();
    }
  };
  const hangup = (): void => {
    // The terminal is gone, and writing to it now raises an error that would
    // end the process before the run is recorded.
    process.stdout.on('error', () => undefined);
    process.stderr.on('error', () => undefined);
    listener();
  };

  const listeners = SIGNALS.map((name) => [name, name === 'SIGHUP' ? hangup : listener] as const);
  for (const [name, each] of listeners) source.on(name, each);
  return () => {
    for (const [name, each] of listeners) source.removeListener(name, each);
  };
}
