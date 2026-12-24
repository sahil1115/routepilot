/**
 * `routepilot run` (spec section 74).
 *
 * Joins the MVP spine end to end:
 *
 *   TASK -> ROUTING -> MODEL -> EXECUTION -> MONITORING -> ESCALATION -> OUTCOME
 *
 * Plans by default and executes only when told. `run` hands a coding agent
 * write access to a workspace, so a mistyped command must not be able to start
 * an agent editing a repository. The default prints the whole routing pass, the
 * adapter that would be used, the budget and the spending ceiling, and runs
 * nothing; `--execute` is the deliberate act.
 *
 * It refuses to execute with no adapter available (reporting the adapter's own
 * setup guidance), to execute a decision the router declined to make, to
 * execute the agent it is running inside, to exceed the request budget without
 * refusing or saying so, and to commit anything, ever (principle 13).
 */

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

import { AgentRegistry } from '../adapters/registry.js';
import { RegistryExecutor } from '../adapters/executor.js';
import { forceEscalation, type ForcedFailure } from '../adapters/force-escalation.js';
import { acceptanceCommands } from '../infra/acceptance-commands.js';
import { buildAdapters, buildableAdapterIds, type AdapterProbe } from '../adapters/build.js';
import { ADAPTER_VERIFICATION } from '../adapters/verification.js';
import { TaskRunner } from '../core/run/task-runner.js';
import { LearnedSuccessModel } from '../core/learning/success-model.js';
import { toEscalationLimits, toLearningPolicy } from '../config/policy.js';
import { recordRun } from '../telemetry/recorder.js';
import type { LocalStore } from '../telemetry/open.js';
import type { RunResult } from '../core/types/run.js';
import { ValidationEngine } from '../core/execution/validation.js';
import { buildRegistries } from '../config/registries.js';
import { toRoutingPolicy } from '../config/policy.js';
import type { RoutePilotConfig } from '../config/types.js';
import { GitWorkspaceObserver } from '../infra/git-workspace-observer.js';
import { NodeCommandRunner } from '../infra/node-command-runner.js';
import {
  discoverProjectChecks,
  toValidationCommands,
  type ProjectCheck,
} from '../infra/project-checks.js';
import {
  assessSpend,
  describeBudget,
  hasPeriodLimit,
  isPeriod,
  ledgerWindowStart,
  tightestPeriod,
  type PeriodStatus,
  type SpendAssessment,
} from '../core/budget/period-budgets.js';
import type { ReservationResult, SpendLedger } from '../core/types/spend.js';
import { block, money, renderTable } from './format.js';
import type { RouteResult } from './route.js';
import { describeReset, describeUnknownSpending, periodLimits, renderBudgets } from './spend.js';
import {
  captureBaseline,
  recordRunChanges,
  type RunBaseline,
  type RunRecord,
} from '../infra/run-snapshot.js';
import { undoHint } from './undo.js';

/** Why a run did not execute. */
export type RunRefusal =
  | 'plan-only'
  | 'no-adapter'
  | 'no-model'
  | 'unknown-adapter'
  | 'nested-session'
  | 'budget-exceeded'
  | 'period-budget-spent'
  | 'spending-unknown';

/** An overspend that was permitted, and by what. */
export interface PermittedOverspend {
  readonly modelId: string;
  /** Expected total cost to success of the selected model. */
  readonly estimate: number;
  readonly budget: number;
  /** Set when the budget was what a session, day or month had left. */
  readonly budgetScope?: RouteResult['decision']['policy']['budgetScope'];
  readonly currency: string;
  /** Configuration said allow, or the user passed `--allow-over-budget`. */
  readonly permittedBy: 'policy' | 'flag';
}

/**
 * Adapters that cannot run inside a session of their own tool.
 *
 * Claude Code cannot be launched from within Claude Code — it crashes every
 * active session, which is a data-loss bug rather than an inconvenience.
 * `scripts/verify-adapter.mjs` has refused this since Phase 5; `run --execute`
 * reaches the same binary by a different path and needs the same guard.
 *
 * Keyed by the environment variable whose presence indicates the session.
 */
const NESTING_GUARDS: ReadonlyMap<string, string> = new Map([['claude-code', 'CLAUDECODE']]);

/** Adapter ids that must not be started from inside the current process's environment. */
export function nestedAdapterIds(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return [...NESTING_GUARDS]
    .filter(([, variable]) => {
      const value = env[variable];
      return value !== undefined && value !== '';
    })
    .map(([adapterId]) => adapterId);
}

/** What `run` produced. */
export interface RunCommandResult {
  readonly route: RouteResult;
  /** Every adapter probed, available or not. */
  readonly probes: readonly AdapterProbe[];
  /** The run, or null when nothing was executed. */
  readonly run: RunResult | null;
  /** Why nothing was executed, or null when something was. */
  readonly refusal: RunRefusal | null;
  /**
   * Set when the run knowingly exceeded the request budget.
   *
   * Never silent: whenever this is non-null the rendered output names the model,
   * the estimate, the budget and what permitted it (spec section 2, rule 7).
   */
  readonly overspend: PermittedOverspend | null;
  /**
   * The configured behaviour when the budget is exceeded.
   *
   * Carried from the configuration the run consulted, not from the decision's
   * policy: the two agree in the real CLI, but the rendered refusal must name
   * the rule that was actually applied.
   */
  readonly onBudgetExceeded: RoutePilotConfig['budgets']['onExceeded'];
  /** The period that had no room when the run tried to claim it. */
  readonly spentPeriod: PeriodStatus | null;
  /** What the run changed, recorded so `routepilot undo` can put it back. */
  readonly changes: RunRecord | null;
  /** How the run is, or would be, checked. Null when it never got that far. */
  readonly checks: readonly ProjectCheck[] | null;
}

/** Options for {@link runTask}. */
export interface RunCommandOptions {
  readonly route: RouteResult;
  readonly config: RoutePilotConfig;
  readonly workspaceRoot: string;
  /** The task text, carried from the caller rather than recovered from the analysis. */
  readonly task: string;
  /** A model the user pinned. Honoured, never explored away from. */
  readonly requestedModelId?: string | undefined;
  /** Actually execute. Absent or false produces a plan and runs nothing. */
  readonly execute?: boolean | undefined;
  /** Inject one synthetic failure. Such runs are excluded from learning and telemetry. */
  readonly forceEscalation?: ForcedFailure | undefined;
  /**
   * Run an explicitly requested model past the request budget.
   *
   * Only consulted when `budgets.onExceeded` is `ask`. A policy of `stop` is
   * the configuration saying no, and a command-line flag does not outrank it.
   */
  readonly allowOverBudget?: boolean | undefined;
  /** Restrict to one adapter id. */
  readonly adapterId?: string | undefined;
  /** Injected for tests, so no process is ever spawned in the suite. */
  readonly registry?: AgentRegistry | undefined;
  readonly probes?: readonly AdapterProbe[] | undefined;
  /** Environment consulted for nesting guards. Injected for tests. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /**
   * Where the run is recorded, and where learning reads and writes.
   *
   * Absent means nothing is recorded, which is a supported way to operate
   * (principle 17) — not a degraded one.
   */
  readonly store?: LocalStore | undefined;
  /**
   * Where spending is claimed and settled. Defaults to `store`.
   *
   * Separate because the dev harness records no telemetry and teaches nothing,
   * yet spends real money, and a budget has to count it.
   */
  readonly ledger?: SpendLedger | undefined;
  /**
   * Record what the run changes, so `routepilot undo` can put it back.
   *
   * Opt-in, because it writes beside the workspace's repository: the CLI asks
   * for it, and a test that drives `runTask` against a scratch directory does
   * not want a record written into whatever repository encloses it.
   */
  readonly recordChanges?: boolean | undefined;
  /** Stops the run when aborted. It still finishes, records and reports. */
  readonly signal?: AbortSignal | undefined;
  /** Reported problems that must not fail the run. */
  readonly onProblem?: ((message: string) => void) | undefined;
}

/**
 * Run one task to a conclusion, or explain why it will not.
 *
 * The routing pass has already happened, and its decision is handed to the
 * runner to execute as-is -- the runner routes nothing. That is what makes the
 * model the plan names, by construction, the model that runs. A runner that
 * re-routed could name a different model than the plan once learning or
 * exploration was in play.
 */
export async function runTask(options: RunCommandOptions): Promise<RunCommandResult> {
  const { route, config } = options;
  const refuse = (
    refusal: RunRefusal,
    probes: readonly AdapterProbe[] = [],
    spentPeriod: PeriodStatus | null = null,
    checks: readonly ProjectCheck[] | null = null,
  ): RunCommandResult => ({
    route,
    probes,
    run: null,
    refusal,
    overspend: null,
    onBudgetExceeded: config.budgets.onExceeded,
    spentPeriod,
    changes: null,
    checks,
  });

  // A decision the router declined is not a failure to report as one. It is a
  // legitimate answer, and executing anyway would override it.
  if (route.decision.selectedModelId === null) return refuse('no-model');

  const built =
    options.registry === undefined
      ? await buildAdapters({
          // A structural copy: `AgentsConfig` names its two adapters as
          // required keys, while `buildAdapters` takes any adapter id. Spreading
          // keeps the config type closed -- a typo'd adapter section is still a
          // schema error -- without forcing the builder to know the names.
          agents: { ...config.agents },
          ...(options.adapterId === undefined ? {} : { only: options.adapterId }),
        })
      : { registry: options.registry, probes: options.probes ?? [] };

  if (options.adapterId !== undefined && !buildableAdapterIds().includes(options.adapterId)) {
    return refuse('unknown-adapter', built.probes);
  }

  if (options.execute !== true) {
    // No runner, so nothing is executed to find out: a plan runs nothing.
    const { checks } = await discoverProjectChecks(options.workspaceRoot);
    return refuse('plan-only', built.probes, null, checks);
  }

  if (built.registry.size === 0) return refuse('no-adapter', built.probes);

  // Checked after the plan branch, so a plan is always available: someone
  // inside a Claude Code session can still ask what would happen, and only
  // execution is refused.
  const nested = nestedAdapterIds(options.env ?? process.env);
  const usable = built.registry.list().filter((adapter) => !nested.includes(adapter.id));
  if (usable.length === 0) return refuse('nested-session', built.probes);

  // Execution gets the *filtered* registry, not the one the filter was derived
  // from. Until this was separated, `usable` decided only whether to refuse, and
  // the run then executed `built.registry` with the blocked adapter still in it
  // -- so with both adapters installed inside a Claude Code session, selection
  // (which orders by id) picked `claude-code` anyway. The guard reported itself
  // satisfied while doing nothing, which is the failure mode it exists to stop.
  const runnable = new AgentRegistry(usable);

  // A selection that knowingly exceeds the request budget is only ever an
  // explicitly requested model (the router never picks one past the budget on
  // its own). What happens next is the configured behaviour, and never
  // nothing: `stop` and `ask` refuse, `allow-fallback` executes and says so.
  const overspend = overspendOf(route.decision, options);
  if (route.decision.budgetExceeded && overspend === null) {
    return refuse('budget-exceeded', built.probes);
  }

  const registries = buildRegistries(config);
  const { models } = registries;

  for (const warning of registries.fleet?.warnings ?? []) options.onProblem?.(warning);

  // Learning is handed to the runner only when it is switched on. Absent, the
  // runner records no observations at all — the difference between "learning is
  // off" and "learning is on with nothing to say" has to stay visible.
  const learned =
    config.learning.enabled && options.store !== undefined && options.forceEscalation === undefined
      ? new LearnedSuccessModel(options.store, toLearningPolicy(config))
      : undefined;

  const commandRunner = new NodeCommandRunner();
  const checks = await projectChecks(options, commandRunner);

  const executor = new RegistryExecutor(runnable);
  if (options.forceEscalation !== undefined) {
    options.onProblem?.(
      `Dev harness: injecting ${options.forceEscalation}; learning and telemetry are disabled. ` +
        (options.forceEscalation === 'provider-failure'
          ? 'Provider retries are disabled to exercise fallback immediately.'
          : 'Subsequent attempts execute normally.'),
    );
  }
  const runner = new TaskRunner({
    models,
    // No router: the decision below is executed as-is.
    executor:
      options.forceEscalation === undefined
        ? executor
        : forceEscalation(executor, options.forceEscalation),
    // Every limit the configuration states, including the request budget as a
    // cap on total spend across retries and escalations. Without these the
    // runner used built-in defaults and the budget bounded selection only.
    limits: {
      // The budget the route was decided under, not the one in the file. They
      // differ whenever `--budget` was passed, and the run must be governed by
      // the same number that chose the model.
      ...toEscalationLimits(config, route.decision.policy.requestBudget),
      ...(options.forceEscalation === 'provider-failure' ? { maxRetriesPerModel: 0 } : {}),
    },
    ...(learned === undefined ? {} : { learned }),
    // Observed, not assumed. Until this was passed the runner defaulted the
    // pre-run state to "healthy", so a repository that was already failing had
    // its failures blamed on the model, escalated away from, and learned from.
    baseline: config.routing.baseline,
    // What actually changed, rather than what the agent said it changed. An
    // edit made through a shell command appears in no tool event, and the
    // change count is what decides whether anything gets validated.
    workspace: new GitWorkspaceObserver(commandRunner),
    // Checks are derived from the workspace's own manifests. Nothing is
    // invented: a repository that declares none is validated by nothing and
    // reports `unverified` rather than `succeeded`.
    validation: new ValidationEngine({
      runner: commandRunner,
      commands: toValidationCommands(checks),
      acceptance: acceptanceCommands(config.routing.acceptance ?? []),
    }),
  });

  // Claimed last, when nothing but the agent is left to start, so no refusal
  // above can leave a claim behind.
  const ledger = options.ledger ?? options.store;
  // Unique across processes, not only across time: parallel runs can start in
  // the same millisecond and must not share a row.
  const requestId = `run-${String(Date.now())}-${randomUUID().slice(0, 8)}`;
  const claim = claimSpend(requestId, options, ledger, overspend !== null);
  if (claim.refusal !== null) return refuse(claim.refusal, built.probes, claim.period);

  // Captured as late as possible -- after every refusal, before the agent and
  // the baseline checks run -- and never allowed to stop the run.
  const baseline = options.recordChanges === true ? await capture(options) : null;

  const run = await runner.run({
    requestId,
    task: options.task,
    workspaceRoot: options.workspaceRoot,
    features: route.analysis.features,
    policy: toRoutingPolicy(config),
    decision: route.decision,
    // The permission decided above, handed to the runner explicitly. The runner
    // refuses an over-budget decision on its own, so this is where the CLI's
    // `budgets.onExceeded` ruling actually takes effect rather than being
    // assumed by both sides.
    allowOverBudget: overspend !== null,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.requestedModelId === undefined
      ? {}
      : { requestedModelId: options.requestedModelId }),
  });

  // The invariant this command exists to keep. It is the same object, not an
  // equal one: the runner was handed the plan's decision and must not have
  // replaced it. A violation is a programming error, so it throws.
  if (run.decision !== route.decision) {
    throw new Error('run executed a decision other than the one it was given');
  }

  // The claim becomes what was spent. If the runner threw, or the process was
  // killed, this line never runs and the projection stands -- deliberately,
  // because the provider has probably billed for the attempt.
  if (claim.reserved) {
    try {
      ledger?.settleSpend(requestId, run.totalCost, estimatedCost(run), Date.now());
    } catch (error) {
      options.onProblem?.(
        `the run finished but its cost could not be recorded, so its projection still counts: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // Section 75's final step. Recording is best-effort and deliberately after
  // the run: telemetry must never be able to fail a task that already
  // succeeded, so a store that throws costs a warning and nothing else.
  if (options.store !== undefined && options.forceEscalation === undefined) {
    try {
      recordRun({
        store: options.store,
        requestId: run.requestId,
        prompt: options.task,
        workspaceRoot: options.workspaceRoot,
        features: route.analysis.features,
        run,
      });
    } catch (error) {
      options.onProblem?.(
        `the run finished but could not be recorded: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  return {
    route,
    probes: built.probes,
    run,
    refusal: null,
    overspend,
    onBudgetExceeded: config.budgets.onExceeded,
    spentPeriod: null,
    changes: baseline === null ? null : await recordChanges(baseline, run, options),
    checks,
  };
}

async function capture(options: RunCommandOptions): Promise<RunBaseline | null> {
  try {
    const store = options.config.telemetry.storagePath;
    return await captureBaseline(options.workspaceRoot, {
      // The telemetry store, when someone keeps it inside the repository: undo
      // must not roll back the record of the run it undoes.
      exclude: store === undefined ? [] : [resolve(store)],
    });
  } catch (error) {
    options.onProblem?.(
      `the workspace could not be captured, so this run cannot be undone: ${describeError(error)}`,
    );
    return null;
  }
}

async function recordChanges(
  baseline: RunBaseline,
  run: RunResult,
  options: RunCommandOptions,
): Promise<RunRecord | null> {
  try {
    return await recordRunChanges(baseline, {
      requestId: run.requestId,
      outcome: run.outcome,
      models: [...new Set(run.attempts.map((attempt) => attempt.modelId))],
    });
  } catch (error) {
    options.onProblem?.(
      `what this run changed could not be recorded, so it cannot be undone: ${describeError(error)}`,
    );
    return null;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Claim this run's projected cost against the session, daily and monthly
 * budgets.
 *
 * Routing already worked within what those budgets had left. This checks again
 * under the store's write lock, because another run may have claimed the same
 * headroom since, and several started together would otherwise all fit.
 */
function claimSpend(
  requestId: string,
  options: RunCommandOptions,
  ledger: SpendLedger | undefined,
  overspendPermitted: boolean,
): {
  readonly reserved: boolean;
  readonly refusal: 'period-budget-spent' | 'spending-unknown' | null;
  readonly period: PeriodStatus | null;
} {
  const { config } = options;
  const { decision } = options.route;
  const limits = periodLimits(config);
  const { currency, onExceeded } = config.budgets;
  const selected = decision.evaluations.find((e) => e.modelId === decision.selectedModelId);
  const expected = selected?.cost.expectedTotalToSuccess ?? 0;
  // Never more than the run is allowed to spend. Only a free model expects to
  // cost more than its budget, by escalating to one that the budget then stops.
  const amount = overspendPermitted
    ? expected
    : Math.min(expected, decision.policy.requestBudget ?? expected);
  const now = Date.now();
  const permitted =
    overspendPermitted ||
    onExceeded === 'allow-fallback' ||
    (onExceeded === 'ask' && options.allowOverBudget === true);

  let period: PeriodStatus | null = null;
  let result: ReservationResult = 'failed';
  try {
    result =
      ledger?.reserveSpend(
        { requestId, startedAt: now, amount, currency },
        ledgerWindowStart(now),
        (entries) => {
          const tightest = tightestPeriod(assessSpend(entries, limits, currency, now));
          if (tightest === null || amount <= tightest.remaining) return true;
          period = tightest;
          return permitted;
        },
      ) ?? 'failed';
  } catch {
    // A store that throws has answered nothing, which is what `failed` means.
    // Whether that stops the run is the budget's decision below, not the
    // store's: without a limit to keep, a broken ledger costs nobody anything.
  }

  if (result === 'refused') return { reserved: false, refusal: 'period-budget-spent', period };

  if (result === 'failed' && hasPeriodLimit(limits)) {
    // `stop` is a hard limit, and a hard limit nobody can measure against is
    // not being honoured. The softer settings proceed, and say what they could
    // not check.
    if (onExceeded === 'stop') {
      return { reserved: false, refusal: 'spending-unknown', period: null };
    }
    options.onProblem?.(`${describeUnknownSpending(config)}. This run is not counted.`);
  }

  // Permitted, and not already announced as an overspend by the caller: the
  // headroom went to another run after this one was routed.
  if (period !== null && !overspendPermitted) {
    const { scope, remaining } = period as PeriodStatus;
    options.onProblem?.(
      `this run is expected to cost ${money(amount, currency)} with ` +
        `${money(remaining ?? 0, currency)} left in the ${scope} budget; running it anyway because ` +
        (onExceeded === 'allow-fallback'
          ? 'budgets.onExceeded is "allow-fallback".'
          : '--allow-over-budget was passed.'),
    );
  }

  return { reserved: result === 'reserved', refusal: null, period };
}

/** How much of a run's cost is projected, because the agent did not report it. */
function estimatedCost(run: RunResult): number {
  return run.attempts
    .filter((attempt) => attempt.usage === null || attempt.usageComplete === false)
    .reduce((sum, attempt) => sum + attempt.cost, 0);
}

/**
 * The checks the workspace itself declares, saying what is missing.
 *
 * Finding none is not an error: the run proceeds and reports `unverified`,
 * which is the truth about it. Configured acceptance criteria can verify a run
 * on their own, so then it is not worth a warning either.
 */
async function projectChecks(
  options: RunCommandOptions,
  runner: NodeCommandRunner,
): Promise<readonly ProjectCheck[]> {
  const { checks, problems } = await discoverProjectChecks(options.workspaceRoot, {
    runner,
    signal: options.signal,
  });
  for (const problem of problems) options.onProblem?.(problem);

  const accepted = (options.config.routing.acceptance?.length ?? 0) > 0;
  if (checks.length === 0 && problems.length === 0 && !accepted) {
    options.onProblem?.(
      'no checks were found in this workspace (package.json scripts, go.mod, Cargo.toml or ' +
        'pytest), so the run cannot be validated and will report "unverified".',
    );
  }
  return checks;
}

/**
 * The permitted overspend, or null when the run is either within budget or
 * must be refused.
 */
function overspendOf(
  decision: RouteResult['decision'],
  options: RunCommandOptions,
): PermittedOverspend | null {
  if (!decision.budgetExceeded || decision.selectedModelId === null) return null;
  const budget = decision.policy.requestBudget;
  if (budget === undefined) return null;

  const behaviour = options.config.budgets.onExceeded;
  const permittedBy: PermittedOverspend['permittedBy'] | null =
    behaviour === 'allow-fallback'
      ? 'policy'
      : behaviour === 'ask' && options.allowOverBudget === true
        ? 'flag'
        : null;
  if (permittedBy === null) return null;

  const selected = decision.evaluations.find((e) => e.modelId === decision.selectedModelId);
  return {
    modelId: decision.selectedModelId,
    estimate: selected?.cost.expectedTotalToSuccess ?? Number.NaN,
    budget,
    budgetScope: decision.policy.budgetScope,
    currency: decision.policy.currency,
    permittedBy,
  };
}

/** Name the model, the estimate and the budget, for any message about an overspend. */
function describeOverBudget(result: RunCommandResult): string {
  const { decision } = result.route;
  const selected = decision.evaluations.find((e) => e.modelId === decision.selectedModelId);
  const currency = decision.policy.currency;
  const estimate =
    selected === undefined
      ? 'an unknown amount'
      : money(selected.cost.expectedTotalToSuccess, currency);
  return (
    `"${decision.selectedModelId ?? 'none'}" is expected to cost ${estimate} against ` +
    againstBudget(decision.policy)
  );
}

/** "a request budget of X", or "X left in the daily budget". */
function againstBudget(policy: {
  readonly requestBudget?: number | undefined;
  readonly budgetScope?: PermittedOverspend['budgetScope'];
  readonly currency: string;
}): string {
  return isPeriod(policy.budgetScope)
    ? describeBudget(policy)
    : `a request budget of ${money(policy.requestBudget, policy.currency)}`;
}

/** What a rendered run may say about budgets that span runs. */
export interface RenderRunOptions {
  readonly config: RoutePilotConfig;
  readonly spending: SpendAssessment | null;
}

/** Render what `run` did, or what it would have done. */
export function renderRun(result: RunCommandResult, options?: RenderRunOptions): string {
  const sections: string[] = [];

  if (result.run === null) {
    sections.push(planHeader(result));
    const adapters = adapterSection(result.probes);
    if (adapters !== null) sections.push(adapters);
    // A refused claim says where the budget stands itself, from a later reading.
    if (options !== undefined && result.spentPeriod === null) {
      const budgets = renderBudgets(options.config, options.spending, result.route.decision);
      if (budgets !== null) sections.push(budgets);
    }
    if (result.checks !== null) sections.push(checksSection(result.checks));
    sections.push(refusalSection(result));
    return sections.join('\n\n');
  }

  const currency = currencyFor(result);
  sections.push(outcomeSection(result.run, currency, result.overspend, result.changes));
  sections.push(attemptsSection(result.run, currency));

  if (result.run.escalations.length > 0) sections.push(escalationSection(result.run));

  return sections.join('\n\n');
}

function planHeader(result: RunCommandResult): string {
  const { decision } = result.route;
  const selected = decision.evaluations.find((e) => e.modelId === decision.selectedModelId);

  const entries: [string, string][] = [
    ['model', decision.selectedModelId ?? 'none selected'],
    ['reason', decision.reason],
    [
      'expected total to success',
      selected === undefined
        ? 'unknown'
        : money(selected.cost.expectedTotalToSuccess, selected.cost.currency),
    ],
  ];
  // The plan shows the marker; only execution has to decide what to do about it.
  if (decision.budgetExceeded)
    entries.push(['budget', `over budget: ${describeOverBudget(result)}`]);

  return `Plan (nothing executed)
${block(entries)}`;
}

function adapterSection(probes: readonly AdapterProbe[]): string | null {
  if (probes.length === 0) return null;

  // Availability and verification are different questions and both are shown.
  // An adapter can be installed and answering version probes while never having
  // executed a single task through RoutePilot, which is true of every one of
  // them today.
  const verified = new Map(ADAPTER_VERIFICATION.map((entry) => [entry.adapterId, entry.status]));

  return renderTable(
    ['adapter', 'available', 'verified', 'detail'],
    probes.map((probe) => [
      probe.adapter.id,
      probe.status.available ? 'yes' : 'no',
      verified.get(probe.adapter.id) ?? 'unknown',
      probe.status.detail ?? probe.status.version ?? '',
    ]),
  );
}

/**
 * How the run would be judged. Shown in the plan because it decides what a
 * result will be worth: with no checks, nothing can say the task was done.
 */
function checksSection(checks: readonly ProjectCheck[]): string {
  if (checks.length === 0) {
    return [
      'Checks',
      '  None found (package.json scripts, go.mod, Cargo.toml or pytest), so nothing would',
      '  confirm the result. Add them, or set routing.acceptance.',
    ].join('\n');
  }
  return `Checks (which of them run depends on the task)\n${renderTable(
    ['CHECK', 'COMMAND', 'FROM'],
    checks.map(({ check, display, source }) => [check, display, source]),
  )}`;
}

function refusalSection(result: RunCommandResult): string {
  switch (result.refusal) {
    case 'plan-only':
      return [
        'Not executed',
        '  This was a plan. Pass --execute to actually run the agent.',
        '',
        '  Starting a real agent spends money and edits your files, so',
        '  RoutePilot never does it without being asked explicitly.',
      ].join('\n');
    case 'no-adapter':
      return [
        'Cannot execute',
        '  No coding agent is available.',
        ...result.probes
          .filter((probe) => !probe.status.available)
          .map(
            (probe) => `    ${probe.adapter.displayName}: ${probe.status.detail ?? 'unavailable'}`,
          ),
      ].join('\n');
    case 'unknown-adapter':
      return `Cannot execute
  Unknown adapter. Known ids: ${buildableAdapterIds().join(', ')}`;
    case 'nested-session':
      return [
        'Cannot execute',
        '  This looks like a session of the very agent RoutePilot would start.',
        '  Running it nested inside itself crashes every active session, so',
        '  RoutePilot will not do it. Run this from a plain terminal.',
      ].join('\n');
    case 'no-model':
      return [
        'Cannot execute',
        '  The router declined to select a model.',
        `  ${result.route.decision.reason}`,
      ].join('\n');
    case 'budget-exceeded':
      return [
        'Cannot execute: over budget',
        `  ${describeOverBudget(result)}.`,
        ...(result.onBudgetExceeded === 'ask'
          ? [
              '',
              '  budgets.onExceeded is "ask". To run it anyway, pass --allow-over-budget',
              '  together with --execute.',
            ]
          : [
              '',
              '  budgets.onExceeded is "stop", so this cannot be overridden from the command line.',
            ]),
      ].join('\n');
    case 'period-budget-spent': {
      const { spentPeriod } = result;
      const { decision } = result.route;
      const { currency } = decision.policy;
      const selected = decision.evaluations.find((e) => e.modelId === decision.selectedModelId);
      return [
        `Cannot execute: ${spentPeriod?.scope ?? 'period'} budget`,
        `  "${decision.selectedModelId ?? 'none'}" is expected to cost ` +
          `${money(selected?.cost.expectedTotalToSuccess ?? 0, currency)}, and ` +
          `${money(spentPeriod?.remaining ?? 0, currency)} of ` +
          `${money(spentPeriod?.limit ?? 0, currency)} is left.`,
        `  Another run claimed the difference after this one was routed. Run it again to`,
        '  route within what remains.',
        `  ${describeReset(spentPeriod ?? undefined)}`,
      ].join('\n');
    }
    case 'spending-unknown':
      return [
        'Cannot execute: spending unknown',
        '  A session, daily or monthly budget is set and budgets.onExceeded is "stop",',
        '  but what has been spent so far cannot be read, so the limit cannot be kept.',
        '  Enable telemetry (it needs Node 22.5 or newer), or set budgets.onExceeded to "ask".',
      ].join('\n');
    default:
      return '';
  }
}

function outcomeSection(
  run: RunResult,
  currency: string,
  overspend: PermittedOverspend | null,
  changes: RunRecord | null,
): string {
  const entries: [string, string][] = [
    ['status', run.outcome],
    ['model', run.finalModelId ?? 'none'],
    ['attempts', String(run.attempts.length)],
    ['total cost', money(run.totalCost, currency)],
    ['reason', run.reason],
    // What actually earned the status. `succeeded` on a lone typecheck and
    // `succeeded` on a full suite print identically otherwise, and they are not
    // remotely the same claim.
    ['verified by', describeEvidence(run)],
  ];
  // What this run is answerable for. Omitted when there is nothing to say --
  // a clean run on a clean repository needs no explanation.
  const attribution = describeAttribution(run);
  if (attribution !== null) entries.push(['attribution', attribution]);
  // Whether the router learned anything, and why not when it did not. This used
  // to be a clause tacked onto the evidence line, which could only ever say
  // "no build or test ran" -- one of eight reasons a run teaches nothing.
  const learning = describeLearning(run);
  if (learning !== null) entries.push(['learning', learning]);
  // An overspend is printed, never implied. This line is the difference between
  // exceeding a budget and exceeding it silently.
  if (overspend !== null) {
    entries.push([
      'over budget',
      `"${overspend.modelId}" was expected to cost ${money(overspend.estimate, overspend.currency)} ` +
        `against ${againstBudget({ ...overspend, requestBudget: overspend.budget })}; executed because ` +
        (overspend.permittedBy === 'policy'
          ? 'budgets.onExceeded is "allow-fallback"'
          : '--allow-over-budget was passed'),
    ]);
  }
  // What was spent against the limit, after the fact. The line above is about
  // a choice RoutePilot made knowingly before starting; this one is about an
  // attempt that cost more than it was projected to, which no projection can
  // prevent once an agent is running.
  if (run.overspend !== null) {
    entries.push([
      'spent over limit',
      `${money(run.overspend.total, currency)} against a limit of ` +
        `${money(run.overspend.limit, currency)}. RoutePilot refuses to *start* an attempt ` +
        'projected past the limit; it cannot stop one already running.',
    ]);
  }
  // Only present when the run stopped to ask something (spec section 30).
  if (run.question !== null) entries.push(['question', run.question]);
  const undo = undoHint(changes);
  if (undo !== null) entries.push(['undo', undo]);

  return `Outcome
${block(entries)}`;
}

/**
 * Which checks produced a verdict, and whether they were enough to learn from.
 *
 * A status line alone cannot separate a run a full test suite vouched for from
 * one a typecheck did. Both read `succeeded`, and only the first is real
 * evidence the task was done — so the checks are named, and a run that cannot
 * train the router says so rather than leaving the reader to assume it did.
 */
function describeEvidence(run: RunResult): string {
  const signals = run.signals;
  if (signals === null) return 'nothing ran';

  const verdicts: [string, boolean | null][] = [
    ['syntax', signals.syntaxValid],
    ['lint', signals.lintPassed],
    ['build', signals.buildPassed],
    ['tests', signals.testsPassed],
    // Acceptance was missing here, so a run verified by nothing *but* its
    // acceptance criteria printed `succeeded` on one line and "nothing produced
    // a verdict" on the next. The two cannot both be true.
    ['acceptance', signals.taskCriteriaMet],
  ];

  const ran = verdicts
    .filter((entry): entry is [string, boolean] => entry[1] !== null)
    .map(([check, passed]) => `${check} ${passed ? 'passed' : 'failed'}`);

  // Why it trained nothing now belongs to the `learning` line, which can name
  // the rule that actually refused rather than guessing at one of them.
  return ran.length === 0 ? 'nothing — no check produced a verdict' : ran.join(', ');
}

/**
 * What this run did to the repository, as separate facts.
 *
 * They co-occur. A run can introduce a regression *and* leave its acceptance
 * criterion unmet *and* inherit a failure it had nothing to do with, and a
 * single verdict would report one of the three and hide the others. So each is
 * a clause, and all of them are printed.
 */
function describeAttribution(run: RunResult): string | null {
  const report = run.taskAttribution;
  if (report === null) return null;

  const named = (attribution: string): string[] =>
    report.comparisons
      .filter((comparison) => comparison.attribution === attribution)
      .map((comparison) => comparison.check);

  const clauses: string[] = [];

  const broke = named('new-failure');
  if (broke.length > 0) clauses.push(`this run broke ${broke.join(', ')}`);

  const inherited = named('preexisting-failure');
  if (inherited.length > 0) {
    clauses.push(
      `${inherited.join(', ')} ${inherited.length === 1 ? 'was' : 'were'} already failing beforehand`,
    );
  }

  const fixed = named('failure-resolved');
  if (fixed.length > 0) clauses.push(`this run fixed ${fixed.join(', ')}`);

  if (report.acceptanceFailed) clauses.push('the acceptance criteria were not met');

  // Said last, and scoped to what it actually covers. The earlier wording --
  // "nothing here is attributable" -- was false: a check that *passes* needs no
  // prior state to count, and so does an acceptance criterion, both of which
  // still train the router. Only failures with no baseline are unattributable.
  if (report.unknownAttribution) {
    clauses.push(
      run.baselineMode === 'skip'
        ? 'no baseline was observed, so the failures above are not attributable'
        : 'some failures had no baseline, so they are not attributable',
    );
  }

  return clauses.length === 0 ? null : clauses.join('; ');
}

/** Plain-English forms of the rules that admit or refuse an observation. */
const ADMISSION_WORDING: Record<string, string> = {
  'not-model-attributable': 'the failure was not the model’s',
  'no-score': 'nothing this run established was attributable to the model',
  'insufficient-evidence': 'too little of the outcome was checked',
  'no-substantive-evidence': 'no build or test produced a verdict',
  escalated: 'more than one model worked on it, so credit cannot be assigned',
  'multiple-models': 'more than one model worked on it, so credit cannot be assigned',
  repaired: 'it took a second try, after being told what failed',
  unverified: 'nothing verified the run',
};

/**
 * Whether the router learned anything, and why not when it did not.
 *
 * Three facts rather than one, because they fail separately: the evidence may
 * not qualify, learning may be switched off, or the write may not have stuck.
 * Reporting only the first would call a disabled learner a refused outcome.
 */
function describeLearning(run: RunResult): string | null {
  const learning = run.learning;
  if (learning === null) return null;

  if (learning.eligibility !== 'admitted') {
    return `nothing — ${ADMISSION_WORDING[learning.eligibility] ?? learning.eligibility}`;
  }
  if (!learning.attempted) return 'nothing — learning is switched off for this run';

  return learning.persisted === true
    ? 'recorded, and stored'
    : 'recorded, but the store did not confirm it was saved';
}

function attemptsSection(run: RunResult, currency: string): string {
  // The briefing column appears only once an attempt has been escalated to,
  // because on a single-attempt run there is nothing to brief about and an
  // empty column would be noise.
  const briefed = run.attempts.some((attempt) => attempt.handoff !== null);

  return renderTable(
    ['#', 'model', 'result', 'failure', 'cost', ...(briefed ? ['briefed'] : [])],
    run.attempts.map((attempt) => [
      String(attempt.index + 1),
      attempt.modelId,
      attempt.succeeded ? 'ok' : attempt.failureType === null ? 'unverified' : 'failed',
      attempt.failureType ?? '',
      money(attempt.cost, currency),
      // Whether this attempt was given an account of what came before. The
      // briefing was built and carried for four releases while no adapter read
      // it, and no output said so either way -- which is why an escalation was
      // described as proving a handoff it had never delivered.
      ...(briefed ? [attempt.handoff === null ? 'no' : 'yes'] : []),
    ]),
  );
}

function escalationSection(run: RunResult): string {
  return renderTable(
    ['from', 'to', 'action', 'why'],
    run.escalations.map((step) => [
      step.fromModelId,
      step.toModelId ?? '',
      step.action,
      step.reason,
    ]),
  );
}

/**
 * The currency the decision was priced in.
 *
 * Taken from the evaluation rather than assumed, so a configuration priced in
 * anything other than USD does not get its numbers relabelled.
 */
function currencyFor(result: RunCommandResult): string {
  const selected = result.route.decision.evaluations.find(
    (evaluation) => evaluation.modelId === result.route.decision.selectedModelId,
  );
  return selected?.cost.currency ?? 'USD';
}
