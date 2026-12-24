/**
 * Validation engine (spec section 30).
 *
 * Decides what to check after a run, and runs it.
 *
 * Expensive validation is avoided where it buys nothing -- a documentation edit
 * does not need a full build -- so the plan is chosen from the task. Validation
 * runs only after execution has finished, never against partial output, since
 * parsing a half-written file would produce failures that say nothing about the
 * model.
 *
 * Commands are never guessed: they come from configuration or from the
 * repository's own manifest scripts. A check with no command is reported as not
 * run (`passed: null`), which is distinct from passing and from failing.
 */

import { isAborted, type CommandOutcome, type CommandRunnerPort } from '../ports.js';
import { keepEnds } from '../escalation/failure-report.js';
import type { TaskScope } from '../types/features.js';
import type { TaskType } from '../types/task.js';
import type {
  ValidationCheck,
  ValidationCheckResult,
  ValidationPlan,
  ValidationReport,
  VerificationVerdict,
} from '../types/execution.js';

/** A command to run for one check. */
export interface CheckCommand {
  readonly command: string;
  readonly args: readonly string[];
  /**
   * The command line is already quoted by whoever built it, so Windows must not
   * quote it again. Set only by `acceptanceCommands`; see
   * `CommandRequest.windowsPreQuoted`.
   */
  readonly windowsPreQuoted?: boolean | undefined;
  /**
   * Whether a finished command turned out to have checked nothing.
   *
   * `go test ./...` and `cargo test` both exit 0 in a project with no tests at
   * all, and pytest exits 5. Read as exit codes the first two are a pass and the
   * last a failure; all three are the same fact, that nothing was tested.
   */
  readonly checkedNothing?: ((outcome: CommandOutcome) => boolean) | undefined;
  /** The command as a person would type it, to tell an agent what failed. */
  readonly display?: string | undefined;
}

/**
 * Commands available for validation, by check.
 *
 * A check may have several, when a repository holds more than one kind of
 * project. All of them must pass, as with acceptance commands.
 */
export type ValidationCommands = Partial<
  Record<ValidationCheck, CheckCommand | readonly CheckCommand[]>
>;

/** Task types that change no code, so most checks are wasted effort. */
const NON_CODE_TASKS: ReadonlySet<TaskType> = new Set<TaskType>([
  'explanation',
  'investigation',
  'documentation',
]);

/** Task types that warrant the full sweep. */
const HEAVY_TASKS: ReadonlySet<TaskType> = new Set<TaskType>([
  'multi-file-refactoring',
  'architecture',
  'migration',
  'performance-optimization',
  'security',
]);

/** Maximum characters of command output retained. */
const MAX_OUTPUT = 4_000;

/** Options for {@link ValidationEngine}. */
export interface ValidationEngineOptions {
  readonly runner: CommandRunnerPort;
  /** Commands to use. Anything absent is reported as not run. */
  readonly commands?: ValidationCommands | undefined;
  /** Explicit user-defined checks of task acceptance criteria. All must pass. */
  readonly acceptance?: readonly CheckCommand[] | undefined;
  /** Milliseconds before a check is abandoned. */
  readonly timeoutMs?: number | undefined;
}

/** Plans and runs post-execution validation. */
export class ValidationEngine {
  readonly #runner: CommandRunnerPort;
  readonly #commands: ValidationCommands;
  readonly #timeoutMs: number;
  readonly #acceptance: readonly CheckCommand[];

  constructor(options: ValidationEngineOptions) {
    this.#runner = options.runner;
    this.#commands = options.commands ?? {};
    this.#timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
    this.#acceptance = options.acceptance ?? [];
  }

  /**
   * Choose what to validate.
   *
   * Scaled to the task, so a rename does not pay for a full build
   * (spec section 30).
   */
  planFor(taskType: TaskType, scope: TaskScope, changedFiles = 0): ValidationPlan {
    const plan = this.#basePlan(taskType, scope, changedFiles);
    if (this.#acceptance.length === 0) return plan;
    // Explicit acceptance criteria apply even when an adapter claims that no
    // files needed changing or the task classifier chooses a lightweight plan.
    return {
      checks: [...plan.checks, 'acceptance'],
      rationale: `${plan.rationale}; configured acceptance criteria must also pass`,
    };
  }

  #basePlan(taskType: TaskType, scope: TaskScope, changedFiles: number): ValidationPlan {
    if (NON_CODE_TASKS.has(taskType) && changedFiles === 0) {
      return {
        checks: [],
        rationale: `${taskType} changed no code, so no validation is warranted`,
      };
    }

    if (taskType === 'documentation' || taskType === 'formatting') {
      return {
        checks: ['syntax'],
        rationale: `${taskType} cannot break behaviour, so only syntax is checked`,
      };
    }

    if (HEAVY_TASKS.has(taskType) || scope === 'repository-wide' || scope === 'many-files') {
      return {
        // `diagnostics` is deliberately absent. It has no command form — the
        // only command source, `commandsFromPackageScripts`, cannot supply one
        // — so planning it guaranteed a permanently skipped check, which made
        // every full-sweep report contain a check that could never run.
        // Diagnostics arrive through `DiagnosticsPort`, not a shell command.
        checks: ['syntax', 'build', 'tests'],
        rationale: `${taskType} at ${scope} scope can break anything, so the full sweep runs`,
      };
    }

    return {
      checks: ['syntax', 'tests'],
      rationale: `${taskType} changes code, so syntax and tests are checked`,
    };
  }

  /**
   * Run a plan.
   *
   * Runs after execution completes, never against partial output.
   */
  async run(
    plan: ValidationPlan,
    workspaceRoot: string,
    signal?: AbortSignal,
  ): Promise<ValidationReport> {
    const results: ValidationCheckResult[] = [];
    const skipped: ValidationCheck[] = [];

    for (const check of plan.checks) {
      if (check === 'acceptance' && this.#acceptance.length > 0) {
        for (const command of this.#acceptance) {
          const result = await this.#runCheck(check, command, workspaceRoot, signal);
          results.push(result);
          if (result.passed === null && !skipped.includes(check)) skipped.push(check);
        }
        continue;
      }
      const command = this.#commands[check];

      if (command === undefined) {
        skipped.push(check);
        results.push({
          check,
          // Not run. Deliberately not `false`: nobody established anything.
          passed: null,
          summary: `no command is configured for the ${check} check, so it was not run`,
          durationMs: 0,
        });
        continue;
      }

      for (const each of asList(command)) {
        const result = await this.#runCheck(check, each, workspaceRoot, signal);
        results.push(result);
        if (result.passed === null && !skipped.includes(check)) skipped.push(check);
      }
    }

    return {
      plan,
      results,
      // Checks that could not run cannot make a report pass or fail.
      passed: results.every((result) => result.passed !== false),
      // ...but a report where nothing ran must not read as a passing one. This
      // is the distinction `passed` cannot carry on its own: it answers "did
      // anything fail", and a plan of all-skipped checks answers that with
      // "no" while establishing nothing at all.
      evaluated: results.some((result) => result.passed !== null),
      skipped,
    };
  }

  /** Plan and run in one step. */
  async validate(
    taskType: TaskType,
    scope: TaskScope,
    workspaceRoot: string,
    changedFiles = 0,
  ): Promise<ValidationReport> {
    return this.run(this.planFor(taskType, scope, changedFiles), workspaceRoot);
  }

  async #runCheck(
    check: ValidationCheck,
    command: CheckCommand,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
  ): Promise<ValidationCheckResult> {
    const started = Date.now();
    const cancelled = (durationMs: number): ValidationCheckResult => ({
      check,
      passed: null,
      summary: `the run was cancelled before the ${check} check finished`,
      durationMs,
    });
    if (isAborted(signal)) return cancelled(0);

    const outcome = await this.#runner.run({
      command: command.command,
      args: command.args,
      cwd: workspaceRoot,
      timeoutMs: this.#timeoutMs,
      ...(command.windowsPreQuoted === true ? { windowsPreQuoted: true } : {}),
      ...(signal === undefined ? {} : { signal }),
    });

    const durationMs = Date.now() - started;
    const output = captured(outcome);

    // Whatever code it exited with. Ctrl-C reaches a check in the terminal's
    // foreground group directly, and a test runner that catches it exits
    // non-zero by itself: an interruption, which must not read as a red suite.
    if (isAborted(signal) && outcome.exitCode !== 0) return cancelled(durationMs);

    if (outcome.timedOut) {
      // Not run, not failed. A command that was killed for taking too long has
      // said nothing about the code: the test suite may have been about to
      // pass, or the machine may have been busy, or a service the check needs
      // may be down. Reporting `false` made the run's own timeout into evidence
      // against the model -- enough for MODEL_WEAKNESS, an escalation bought on
      // it, and a negative observation learned from it -- and contradicted the
      // promise SECURITY.md makes about timeouts.
      return {
        check,
        passed: null,
        summary: `the ${check} check timed out before producing a verdict`,
        durationMs,
        output,
      };
    }

    if (!outcome.started) {
      // The command could not be launched at all. That is an environment
      // problem, not a failing check, so it is reported as not run.
      return {
        check,
        passed: null,
        summary: `the ${check} command could not be started: ${outcome.stderr.trim()}`,
        durationMs,
        output,
      };
    }

    if (outcome.exitCode === null) {
      // Started, then died without an exit code: killed by a signal, or the
      // host ran out of memory. `exitCode === 0` would have called that a
      // failing check. It is an unfinished one.
      return {
        check,
        passed: null,
        summary: `the ${check} command was terminated before it finished`,
        durationMs,
        output,
      };
    }

    if (command.checkedNothing?.(outcome) === true) {
      return {
        check,
        passed: null,
        summary: `the ${check} command ran but found nothing to check`,
        exitCode: outcome.exitCode,
        durationMs,
        output,
      };
    }

    const passed = outcome.exitCode === 0;
    return {
      check,
      passed,
      summary: passed
        ? `${check} passed`
        : `${check} failed with exit code ${String(outcome.exitCode)}`,
      ...(command.display === undefined ? {} : { command: command.display }),
      exitCode: outcome.exitCode,
      output,
      durationMs,
    };
  }
}

/**
 * One check's verdict across a whole report.
 *
 * A check can appear more than once — every configured acceptance command is
 * its own result — so the aggregate is decisive-failure-first: any failure
 * fails it, any result that established nothing leaves it unestablished, and a
 * check with no results at all is `null` rather than `false`.
 *
 * Shared because the same question is asked in three places now — the outcome
 * record, the baseline, and the comparison between them — and three copies of
 * "is this check green" is how they come to disagree.
 */
export function checkVerdict(
  report: ValidationReport | undefined,
  check: ValidationCheck,
): boolean | null {
  const results = report?.results.filter((result) => result.check === check) ?? [];
  if (results.some((result) => result.passed === false)) return false;
  if (results.length === 0 || results.some((result) => result.passed === null)) return null;
  return true;
}

/** A configured acceptance gate cannot be satisfied by other passing checks. */
export function verificationVerdict(report: ValidationReport | undefined): VerificationVerdict {
  if (report === undefined) return 'unverified';
  if (!report.passed) return 'failed';
  if (!report.evaluated) return 'unverified';
  if (report.plan.checks.includes('acceptance')) {
    const acceptance = report.results.filter((result) => result.check === 'acceptance');
    if (acceptance.length === 0 || acceptance.some((result) => result.passed !== true)) {
      return 'unverified';
    }
  }
  return 'verified';
}

/**
 * How to invoke a package manager, when naming it is not enough.
 *
 * `args` are placed before the derived `run <script>` arguments.
 */
export interface PackageManagerCommand {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
}

/**
 * Derive validation commands from a repository's own manifest scripts.
 *
 * Nothing is invented: a check is only configured when the repository actually
 * declares a script for it.
 */
export function commandsFromPackageScripts(
  scripts: Readonly<Record<string, string>>,
  packageManager: string | PackageManagerCommand = 'npm',
): Partial<Record<ValidationCheck, CheckCommand>> {
  // A plain string is the common case. The object form exists because on
  // Windows `npm` is a `.cmd` that cannot be spawned without a shell, so the
  // caller has to supply Node plus npm's own entry point instead -- which needs
  // leading arguments, not just a different command name. See
  // `src/infra/npm-command.ts`.
  const manager: PackageManagerCommand =
    typeof packageManager === 'string' ? { command: packageManager, args: [] } : packageManager;

  const commands: Partial<Record<ValidationCheck, CheckCommand>> = {};
  const run = (script: string): CheckCommand => ({
    command: manager.command,
    args: [...(manager.args ?? []), 'run', script],
  });

  const assign = (check: ValidationCheck, candidates: readonly string[]): void => {
    const found = candidates.find((name) => {
      const script: unknown = scripts[name];
      // `npm init` writes a test script that only says there are no tests and
      // fails. It declares nothing, and taking it at its word fails every run.
      return typeof script === 'string' && !script.includes('no test specified');
    });
    if (found !== undefined) {
      Object.assign(commands, { [check]: run(found) });
    }
  };

  assign('syntax', ['typecheck', 'type-check', 'tsc']);
  assign('lint', ['lint']);
  assign('build', ['build', 'compile']);
  assign('tests', ['test', 'tests']);

  return commands;
}

function asList(command: CheckCommand | readonly CheckCommand[]): readonly CheckCommand[] {
  return 'command' in command ? [command] : command;
}

/** Terminal control sequences, colours mostly, which mean nothing anywhere else. */
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * What a command said, short enough to keep.
 *
 * Shortened per stream, not after joining them. `cargo test` writes its failures
 * to stdout and a line for every crate it compiled to stderr, and one long
 * stream would otherwise push the other out.
 */
function captured(outcome: CommandOutcome): string {
  const stdout = outcome.stdout.replace(ANSI, '').trim();
  const stderr = outcome.stderr.replace(ANSI, '').trim();
  const half = MAX_OUTPUT / 2;
  return [
    keepEnds(stdout, Math.max(half, MAX_OUTPUT - stderr.length)),
    keepEnds(stderr, Math.max(half, MAX_OUTPUT - stdout.length)),
  ]
    .filter((text) => text !== '')
    .join('\n');
}
