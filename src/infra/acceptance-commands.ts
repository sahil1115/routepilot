/**
 * Turning configured acceptance criteria into runnable commands.
 *
 * This is the **one** place in RoutePilot that deliberately runs a command
 * string through a shell, and `docs/SECURITY.md` documents it as the single
 * exception to the argument-array rule rather than pretending it does not
 * exist.
 *
 * ## Why a shell is the point here
 *
 * An acceptance criterion is whatever proves *this* task was done, and in
 * practice that is a pipeline: `curl -s localhost:3000/health | grep -q ok`, or
 * `pytest -k billing && ./scripts/smoke.sh`. An argv array cannot express those,
 * and a check nobody can write is a check nobody runs — which is the gap that
 * left `taskCriteriaMet` permanently null for six phases.
 *
 * ## The trust decision, stated plainly
 *
 * These strings come from `routing.acceptance` in a configuration file, and
 * configuration is discovered from the working directory
 * (`routepilot.config.json`, `.routepilot.json`, `config/routepilot.json`). So a
 * repository can ship one, and running RoutePilot inside that repository runs
 * its commands.
 *
 * That is the same trust boundary RoutePilot already operates on: validation
 * commands come from the workspace's own `package.json` scripts, so `npm run
 * test` in a cloned repository already executes whatever that repository says.
 * A user who runs a coding agent against a repository has already decided to
 * trust it. This does not widen that boundary — but it does mean a hostile
 * repository has one more way to run code, and pretending otherwise in the
 * security documentation would be worse than saying so.
 *
 * What it must never become is a path for *model* output, an adapter, or a
 * prompt to reach a shell. Those are untrusted by construction, and nothing
 * here takes input from them.
 */

import type { CheckCommand } from '../core/execution/validation.js';

/**
 * Wrap each configured criterion for its platform's shell.
 *
 * `windowsPreQuoted` is set because the whole command is handed to `cmd.exe` as
 * one already-quoted argument; letting the runtime re-quote it would corrupt any
 * embedded quotes. The flag is declared here, by the caller that knows why,
 * rather than inferred downstream from the shape of these arguments.
 */
export function acceptanceCommands(commands: readonly string[]): CheckCommand[] {
  return commands.map((command) =>
    process.platform === 'win32'
      ? {
          command: 'cmd.exe',
          args: ['/d', '/s', '/c', `"${command}"`],
          windowsPreQuoted: true,
          display: command,
        }
      : { command: '/bin/sh', args: ['-c', command], display: command },
  );
}
