/**
 * Budgets that span runs, as the CLI applies and shows them (spec section 16).
 *
 * The arithmetic lives in `src/core/budget`. This joins it to the configuration
 * and the local store, and owns the wording: every place that mentions a
 * session, daily or monthly budget says the same thing about it.
 */

import type { RoutePilotConfig } from '../config/types.js';
import {
  assessSpend,
  effectiveBudget,
  hasPeriodLimit,
  isPeriod,
  ledgerWindowStart,
  startOfMonth,
  type PeriodStatus,
  type SpendAssessment,
} from '../core/budget/period-budgets.js';
import type { RoutingDecision, RoutingPolicy } from '../core/types/routing.js';
import type { ModelSpend, PeriodLimits, SpendLedger } from '../core/types/spend.js';
import { block, count, money, percent, plural, renderTable } from './format.js';

/** The limits a configuration sets on spending across runs. */
export function periodLimits(config: RoutePilotConfig): PeriodLimits {
  const { session, daily, monthly } = config.budgets;
  return { session, daily, monthly };
}

/** Recorded spending against the configured limits, or null when it cannot be read. */
export function assessSpending(
  config: RoutePilotConfig,
  ledger: SpendLedger,
  now: number = Date.now(),
): SpendAssessment | null {
  const entries = ledger.loadSpend(ledgerWindowStart(now));
  return entries === null
    ? null
    : assessSpend(entries, periodLimits(config), config.budgets.currency, now);
}

/**
 * The routing overrides a command line and recorded spending imply together.
 *
 * `--budget` replaces the configured request budget, as it always has. It does
 * not outrank a wider limit: a flag about one task is not permission to spend
 * past the month.
 */
export function budgetOverrides(
  config: RoutePilotConfig,
  flag: number | undefined,
  assessment: SpendAssessment | null,
): Partial<RoutingPolicy> {
  return effectiveBudget(flag ?? config.budgets.request, assessment);
}

/** Why limits wider than one request cannot be applied right now. */
export function describeUnknownSpending(config: RoutePilotConfig): string {
  return (
    'what has been spent so far cannot be read' +
    (config.telemetry.enabled ? '' : ' because telemetry is disabled') +
    ', so the session, daily and monthly budgets cannot be applied'
  );
}

/**
 * Where each limited period stands, for a routing decision or a plan.
 *
 * Null when no such limit is configured: a block about budgets nobody set is
 * noise.
 */
export function renderBudgets(
  config: RoutePilotConfig,
  assessment: SpendAssessment | null,
  decision: RoutingDecision,
): string | null {
  if (!hasPeriodLimit(periodLimits(config))) return null;
  if (assessment === null) return `Budgets\n  Note: ${describeUnknownSpending(config)}.`;

  const rows = assessment.periods
    .filter((period) => period.limit !== null)
    .map((period): [string, string] => [
      period.scope,
      `${money(period.remaining ?? 0, assessment.currency)} left of ` +
        `${money(period.limit ?? 0, assessment.currency)}` +
        (decision.policy.budgetScope === period.scope ? '  <- limits this task' : ''),
    ]);

  const advice = adviceFor(assessment, decision);
  return `Budgets\n${block(rows)}${advice === null ? '' : `\n\n${advice}`}`;
}

/** What to do about a period budget that stopped a task. Null when none did. */
function adviceFor(assessment: SpendAssessment, decision: RoutingDecision): string | null {
  const { policy } = decision;
  if (decision.selectedModelId !== null || !isPeriod(policy.budgetScope)) return null;
  // Only where money was the obstacle. A task no model is confident about is
  // not fixed by waiting for midnight.
  if (decision.evaluations.every((candidate) => candidate.withinBudget)) return null;

  const period = assessment.periods.find((entry) => entry.scope === policy.budgetScope);
  return [
    `  The ${policy.budgetScope} budget is what stopped this. ${describeReset(period)}`,
    ...(policy.onBudgetExceeded === 'ask'
      ? ['  To spend past it once: --model <id> --allow-over-budget --execute']
      : []),
    `  To change it: budgets.${policy.budgetScope} in your configuration.`,
  ].join('\n');
}

/** When a period has room again, in words. */
export function describeReset(period: PeriodStatus | undefined): string {
  if (period === undefined || period.resetsAt === null) return '';
  return period.scope === 'session'
    ? `It resets after an hour without a run (${timestamp(period.resetsAt)}).`
    : `It resets at ${timestamp(period.resetsAt)}.`;
}

/** What `routepilot spend` reports. */
export interface SpendReport {
  /** Null when spending cannot be read, which is not the same as none. */
  readonly spending: SpendAssessment | null;
  readonly byModel: readonly ModelSpend[];
  readonly onExceeded: RoutePilotConfig['budgets']['onExceeded'];
}

/** Gather the report. */
export function buildSpendReport(
  config: RoutePilotConfig,
  ledger: SpendLedger,
  now: number = Date.now(),
): SpendReport {
  return {
    spending: assessSpending(config, ledger, now),
    byModel: ledger.spendByModel(startOfMonth(now)),
    onExceeded: config.budgets.onExceeded,
  };
}

/** Render the report for a terminal. */
export function renderSpend(report: SpendReport, config: RoutePilotConfig): string {
  const { spending } = report;
  if (spending === null) {
    const unknown = describeUnknownSpending(config);
    return `Spending is unknown: ${unknown}.`;
  }

  const { currency } = spending;
  const sections = [
    `Spending\n${renderTable(
      ['PERIOD', 'SPENT', 'LIMIT', 'LEFT', 'USED', 'RESETS'],
      spending.periods.map((period) => [
        period.scope,
        money(period.spent, currency),
        period.limit === null ? 'none set' : money(period.limit, currency),
        period.remaining === null ? '-' : money(period.remaining, currency),
        period.limit === null || period.limit === 0 ? '-' : percent(period.spent / period.limit),
        period.resetsAt === null ? '-' : timestamp(period.resetsAt),
      ]),
    )}`,
  ];

  if (report.byModel.length > 0) {
    sections.push(
      `By model, this month\n${renderTable(
        ['MODEL', 'ATTEMPTS', 'SPENT'],
        report.byModel.map((row) => [
          row.modelId,
          count(row.attempts),
          money(row.amount, row.currency),
        ]),
      )}`,
    );
  }

  const notes: string[] = [];
  if (spending.estimatedThisMonth > 0) {
    notes.push(
      `${money(spending.estimatedThisMonth, currency)} of this month is estimated, not reported by the agent.`,
    );
  }
  if (spending.unsettledRuns > 0) {
    notes.push(
      `${plural(spending.unsettledRuns, 'run')} still going or interrupted, counted at the projected cost.`,
    );
  }
  if (spending.otherCurrencies.length > 0) {
    notes.push(
      `Spending in ${spending.otherCurrencies.join(', ')} is recorded but not counted: budgets are in ${currency}.`,
    );
  }
  notes.push(
    hasPeriodLimit(periodLimits(config))
      ? `When a limit would be passed: ${report.onExceeded} (budgets.onExceeded).`
      : 'No session, daily or monthly budget is configured, so nothing here limits a run.',
  );
  sections.push(notes.map((note) => `  ${note}`).join('\n'));

  return sections.join('\n\n');
}

/** Local time to the minute, in an order that sorts and cannot be misread. */
function timestamp(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}
