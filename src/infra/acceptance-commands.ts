import type { CheckCommand } from '../core/execution/validation.js';

/** Explicitly configured shell programs, with the workspace passed separately as cwd. */
export function acceptanceCommands(commands: readonly string[]): CheckCommand[] {
  return commands.map((command) =>
    process.platform === 'win32'
      ? { command: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`] }
      : { command: '/bin/sh', args: ['-c', command] },
  );
}
