/**
 * What a workspace declares about how to check itself.
 *
 * RoutePilot judges a run by the repository's own checks, and until 0.9.15 it
 * only knew how to find them in `package.json`. Every run in a Python, Go or
 * Rust repository therefore ended `unverified`: nothing was checked, a cheap
 * model's failure was never noticed, so nothing was ever escalated from it, and
 * nothing was learned.
 *
 * The rule is the one `package.json` scripts were held to: nothing is guessed.
 * Go and Rust define one way to test a project, and its manifest is what says
 * the project is one. Python does not, so pytest runs only where the repository
 * mentions it *and* the interpreter can import it. A missing pytest exits 1,
 * exactly as a failing suite does, and would be read as one.
 *
 * Only manifests at the workspace root are read. A repository can hold several
 * kinds of project, and then the checks of all of them run.
 */

import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isAborted, type CommandOutcome, type CommandRunnerPort } from '../core/ports.js';
import {
  commandsFromPackageScripts,
  type CheckCommand,
  type ValidationCommands,
} from '../core/execution/validation.js';
import type { ValidationCheck } from '../core/types/execution.js';
import { resolveNpmCommand } from './npm-command.js';

/** One check found, and what in the repository declared it. */
export interface ProjectCheck {
  readonly check: ValidationCheck;
  readonly command: CheckCommand;
  /** The command as a person would type it. */
  readonly display: string;
  /** The file that declared it. */
  readonly source: string;
}

/** Everything found in one workspace. */
export interface ProjectChecks {
  readonly checks: readonly ProjectCheck[];
  /** Checks the repository declares that cannot run on this machine, and why. */
  readonly problems: readonly string[];
}

/** Options for {@link discoverProjectChecks}. */
export interface DiscoverOptions {
  /**
   * Used to ask whether pytest can be imported. Absent, nothing is run and
   * pytest is reported on the repository's word: a plan executes nothing.
   */
  readonly runner?: CommandRunnerPort | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/** Find the checks a workspace declares. Never throws for an unreadable one. */
export async function discoverProjectChecks(
  workspaceRoot: string,
  options: DiscoverOptions = {},
): Promise<ProjectChecks> {
  const read = (file: string): Promise<string | null> =>
    readFile(join(workspaceRoot, file), 'utf8').catch(() => null);

  const python = await pythonChecks(workspaceRoot, read, options);
  return {
    checks: [
      ...nodeChecks(await read('package.json')),
      ...goChecks(await read('go.mod'), options.platform ?? process.platform),
      ...rustChecks(await read('Cargo.toml')),
      ...python.checks,
    ],
    problems: python.problems,
  };
}

/** The same checks, as the validation engine takes them. */
export function toValidationCommands(checks: readonly ProjectCheck[]): ValidationCommands {
  const commands: Partial<Record<ValidationCheck, CheckCommand[]>> = {};
  for (const { check, command, display } of checks) {
    (commands[check] ??= []).push({ ...command, display });
  }
  return commands;
}

// ---------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------

function nodeChecks(manifest: string | null): ProjectCheck[] {
  if (manifest === null) return [];
  let scripts: Record<string, string>;
  try {
    scripts = (JSON.parse(manifest) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return [];
  }

  // The package manager is resolved for this platform, not assumed. On Windows
  // a bare `npm` cannot be spawned without a shell.
  const commands = commandsFromPackageScripts(scripts, resolveNpmCommand());
  return (Object.entries(commands) as [ValidationCheck, CheckCommand][]).map(
    ([check, command]) => ({
      check,
      command,
      display: `npm run ${command.args.at(-1) ?? ''}`,
      source: 'package.json',
    }),
  );
}

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

function goChecks(manifest: string | null, platform: NodeJS.Platform): ProjectCheck[] {
  if (manifest === null) return [];
  const go = (check: ValidationCheck, args: string[], shown = args): ProjectCheck => ({
    check,
    command: {
      command: 'go',
      args,
      checkedNothing: check === 'tests' ? noGoTests : noGoPackages,
    },
    display: `go ${shown.join(' ')}`,
    source: 'go.mod',
  });

  return [
    go('syntax', ['vet', './...']),
    // Discarded explicitly. With a single main package `go build ./...` leaves
    // the binary in the workspace, where it would look like the agent's work.
    go(
      'build',
      ['build', '-o', platform === 'win32' ? 'NUL' : '/dev/null', './...'],
      ['build', './...'],
    ),
    go('tests', ['test', './...']),
  ];
}

function noGoPackages(outcome: CommandOutcome): boolean {
  return /matched no packages|no packages to (vet|test|build)/.test(outcome.stderr);
}

/** `go test` exits 0 and prints `[no test files]` where there is nothing to run. */
function noGoTests(outcome: CommandOutcome): boolean {
  if (outcome.exitCode !== 0) return noGoPackages(outcome);
  return !outcome.stdout
    .split('\n')
    .some((line) => /^ok\s/.test(line) && !line.includes('[no tests to run]'));
}

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

function rustChecks(manifest: string | null): ProjectCheck[] {
  if (manifest === null) return [];
  // At a workspace root cargo otherwise covers only the default members.
  const all = /^\s*\[workspace\]/m.test(manifest) ? ['--workspace'] : [];
  const cargo = (check: ValidationCheck, args: string[]): ProjectCheck => ({
    check,
    command: {
      command: 'cargo',
      args,
      ...(check === 'tests' ? { checkedNothing: noRustTests } : {}),
    },
    display: `cargo ${args.join(' ')}`,
    source: 'Cargo.toml',
  });

  return [
    // `--tests`, so test code that no longer compiles is caught here too.
    cargo('syntax', ['check', '--tests', ...all]),
    cargo('build', ['build', ...all]),
    cargo('tests', ['test', ...all]),
  ];
}

/** `cargo test` exits 0 after "running 0 tests". */
function noRustTests(outcome: CommandOutcome): boolean {
  return outcome.exitCode === 0 && !/^running [1-9]\d* tests?$/m.test(outcome.stdout);
}

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

/** Files whose presence alone says the project is tested with pytest. */
const PYTEST_FILES = ['pytest.ini', '.pytest.ini', 'conftest.py', 'tests/conftest.py'];

/** Files that say so by naming it, as configuration or as a dependency. */
const PYTEST_MENTIONS = [
  'pyproject.toml',
  'setup.cfg',
  'tox.ini',
  'Pipfile',
  'requirements.txt',
  'requirements-dev.txt',
  'requirements-test.txt',
  'dev-requirements.txt',
  'test-requirements.txt',
  'requirements/dev.txt',
  'requirements/test.txt',
];

/** pytest's own code for "no tests were collected". */
const PYTEST_NOTHING_COLLECTED = 5;

/**
 * Parse every Python file and run none of them.
 *
 * `compile()` rather than `compileall`, which writes a `__pycache__` beside
 * everything it reads. Hidden directories and virtual environments are skipped:
 * they are not the project's code.
 */
const PARSE_ALL = `
import os, sys, tokenize, warnings
warnings.simplefilter("ignore")
count = bad = 0
for base, dirs, files in os.walk("."):
    dirs[:] = [d for d in dirs if not d.startswith(".") and "{{" not in d
        and d not in ("node_modules", "__pycache__", "site-packages")
        and not os.path.exists(os.path.join(base, d, "pyvenv.cfg"))]
    for name in files:
        if not name.endswith(".py"):
            continue
        path = os.path.join(base, name)
        count += 1
        try:
            with tokenize.open(path) as handle:
                compile(handle.read(), path, "exec", dont_inherit=True)
        except (SyntaxError, ValueError) as error:
            bad += 1
            print("%s: %s" % (path, error))
        except OSError:
            count -= 1
print("parsed %d files" % count)
sys.exit(1 if bad else 0)
`.trim();

async function pythonChecks(
  workspaceRoot: string,
  read: (file: string) => Promise<string | null>,
  options: DiscoverOptions,
): Promise<ProjectChecks> {
  const source = await pytestDeclaredIn(workspaceRoot, read);
  if (source === null) return { checks: [], problems: [] };

  const python = await findPython(workspaceRoot, options);
  if (options.runner !== undefined) {
    const probe = await options.runner.run({
      command: python,
      args: ['-B', '-m', 'pytest', '--version'],
      cwd: workspaceRoot,
      timeoutMs: 60_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    // Interrupted while asking: that says nothing about whether pytest is there.
    if (isAborted(options.signal)) return { checks: [], problems: [] };
    if (probe.exitCode !== 0) {
      return {
        checks: [],
        problems: [
          `${source} says this project is tested with pytest, but "${python}" cannot run it, so ` +
            'its tests will not be. Install the project’s dependencies, or activate its virtual ' +
            'environment, and run this again.',
        ],
      };
    }
  }

  return {
    checks: [
      {
        check: 'syntax',
        command: {
          command: python,
          args: ['-B', '-c', PARSE_ALL],
          checkedNothing: (outcome) => /^parsed 0 files/m.test(outcome.stdout),
        },
        display: 'parse every .py file',
        source,
      },
      {
        check: 'tests',
        command: {
          command: python,
          // `-B`: no `__pycache__` left behind for the run to be blamed for.
          args: ['-B', '-m', 'pytest'],
          checkedNothing: (outcome) => outcome.exitCode === PYTEST_NOTHING_COLLECTED,
        },
        display: 'python -m pytest',
        source,
      },
    ],
    problems: [],
  };
}

/** The file that says this project uses pytest, or null when none does. */
async function pytestDeclaredIn(
  workspaceRoot: string,
  read: (file: string) => Promise<string | null>,
): Promise<string | null> {
  for (const file of PYTEST_FILES) {
    if (await exists(join(workspaceRoot, file))) return file;
  }
  for (const file of PYTEST_MENTIONS) {
    // Comments do not count: "# we no longer use pytest" declares nothing.
    const text = (await read(file))?.replace(/(^|\s)[#;].*$/gm, '');
    if (text !== undefined && /\bpytest\b/.test(text)) return file;
  }
  return null;
}

/**
 * The interpreter this project's dependencies are installed for.
 *
 * The activated environment first, because it is what typing `pytest` would
 * use; then one kept in the workspace, where `uv` and most guides put it; then
 * whatever is on the path.
 */
async function findPython(workspaceRoot: string, options: DiscoverOptions): Promise<string> {
  const windows = (options.platform ?? process.platform) === 'win32';
  const inside = windows ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  const active = (options.env ?? process.env)['VIRTUAL_ENV'];

  const environments = [
    ...(active === undefined || active === '' ? [] : [active]),
    join(workspaceRoot, '.venv'),
    join(workspaceRoot, 'venv'),
  ];
  for (const environment of environments) {
    const python = join(environment, ...inside);
    if (await exists(python)) return python;
  }
  return windows ? 'python' : 'python3';
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
