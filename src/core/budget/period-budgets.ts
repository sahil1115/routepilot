/**
 * Holding session, daily and monthly budgets against recorded spending
 * (spec section 16).
 *
 * What is left in the tightest period becomes the request budget the router
 * works within, rather than a separate gate in front of it. A gate can only say
 * no; the router can pick a cheaper model that still fits, keep escalation
 * inside the same amount, and let a model that costs nothing run on a day whose
 * budget is gone. All of that already worked for the request budget.
 *
 * Pure: the entries and the clock are arguments.
 */

import type { RoutingPolicy } from '../types/routing.js';
import {
  PERIOD_SCOPES,
  type BudgetScope,
  type PeriodLimits,
  type PeriodScope,
  type SpendEntry,
} from '../types/spend.js';

/**
 * Inactivity that ends a session.
 *
 * Every CLI invocation is its own process, so nothing in the system marks where
 * a session begins. A stretch of runs with no gap longer than this is what a
 * person would call one.
 */
export const SESSION_IDLE_MS = 60 * 60 * 1000;

/**
 * How far before the month to read.
 *
 * A session can straddle midnight on the first, so entries from before the
 * month still matter to it.
 */
const SESSION_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/** Where one period stands. */
export interface PeriodStatus {
  readonly scope: PeriodScope;
  /** Null when no limit is configured at this scope. */
  readonly limit: number | null;
  readonly spent: number;
  /** Never negative, and null when there is no limit to have anything left of. */
  readonly remaining: number | null;
  /** When the period frees up again. Null for a session nothing has started. */
  readonly resetsAt: number | null;
}

/** Spending against every period, at one moment. */
export interface SpendAssessment {
  readonly currency: string;
  readonly periods: readonly PeriodStatus[];
  /** This month's runs that never finished, counted at their projected cost. */
  readonly unsettledRuns: number;
  /** How much of this month's spending is projected rather than reported. */
  readonly estimatedThisMonth: number;
  /** Currencies in the ledger that cannot be added to this one. */
  readonly otherCurrencies: readonly string[];
}

/** Whether any limit wider than one request is configured. */
export function hasPeriodLimit(limits: PeriodLimits): boolean {
  return PERIOD_SCOPES.some((scope) => limits[scope] !== undefined);
}

/** Midnight this morning, in the user's own time zone. */
export function startOfDay(now: number): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Midnight on the first of this month, in the user's own time zone. */
export function startOfMonth(now: number): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

/** The earliest entry any period containing `now` could need. */
export function ledgerWindowStart(now: number): number {
  return startOfMonth(now) - SESSION_LOOKBACK_MS;
}

/** Compare recorded spending with the configured limits. */
export function assessSpend(
  entries: readonly SpendEntry[],
  limits: PeriodLimits,
  currency: string,
  now: number,
): SpendAssessment {
  // Amounts in another currency are named, not converted and not dropped in
  // silence: adding them would be wrong and ignoring them quietly would
  // understate what was spent.
  const comparable = entries.filter((entry) => entry.currency === currency);
  const monthStart = startOfMonth(now);
  const month = comparable.filter((entry) => entry.startedAt >= monthStart);
  const session = currentSession(comparable, now);

  const date = new Date(now);
  const spentBy: Record<PeriodScope, number> = {
    session: total(session),
    daily: total(comparable.filter((entry) => entry.startedAt >= startOfDay(now))),
    monthly: total(month),
  };
  // Built from calendar fields rather than by adding 24 hours, which lands an
  // hour out on the two days a year the clocks change.
  const resets: Record<PeriodScope, number | null> = {
    session: session.length === 0 ? null : Math.max(...session.map(lastActivity)) + SESSION_IDLE_MS,
    daily: new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime(),
    monthly: new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime(),
  };

  return {
    currency,
    periods: PERIOD_SCOPES.map((scope) => {
      const limit = limits[scope] ?? null;
      const spent = spentBy[scope];
      return {
        scope,
        limit,
        spent,
        remaining: limit === null ? null : Math.max(0, limit - spent),
        resetsAt: resets[scope],
      };
    }),
    unsettledRuns: month.filter((entry) => entry.settledAt === null).length,
    estimatedThisMonth: month.reduce((sum, entry) => sum + entry.estimatedAmount, 0),
    otherCurrencies: [
      ...new Set(
        entries.filter((entry) => entry.currency !== currency).map((entry) => entry.currency),
      ),
    ].sort(),
  };
}

/** The limited period with the least left. Null when no period is limited. */
export function tightestPeriod(
  assessment: SpendAssessment,
): (PeriodStatus & { readonly remaining: number }) | null {
  let tightest: (PeriodStatus & { readonly remaining: number }) | null = null;
  for (const period of assessment.periods) {
    if (period.remaining === null) continue;
    if (tightest === null || period.remaining < tightest.remaining) {
      tightest = { ...period, remaining: period.remaining };
    }
  }
  return tightest;
}

/**
 * The budget one request may use: its own limit, or what a period has left.
 *
 * The scope travels with the amount, because "no model fits 0.03" is useless
 * advice to someone whose request budget is 1.00 and whose day is spent.
 */
export function effectiveBudget(
  requestBudget: number | undefined,
  assessment: SpendAssessment | null,
): Pick<RoutingPolicy, 'requestBudget' | 'budgetScope'> {
  const tightest = assessment === null ? null : tightestPeriod(assessment);
  if (tightest !== null && (requestBudget === undefined || tightest.remaining < requestBudget)) {
    return { requestBudget: tightest.remaining, budgetScope: tightest.scope };
  }
  return requestBudget === undefined ? {} : { requestBudget };
}

/** Name a policy's budget so the reader knows which setting it came from. */
export function describeBudget(
  policy: Pick<RoutingPolicy, 'requestBudget' | 'budgetScope' | 'currency'>,
): string {
  if (policy.requestBudget === undefined) return 'unlimited request budget';
  const amount = `${policy.requestBudget.toFixed(4)} ${policy.currency}`;
  return isPeriod(policy.budgetScope)
    ? `${amount} left in the ${policy.budgetScope} budget`
    : `${amount} request budget`;
}

/** Whether a budget scope spans more than one request. */
export function isPeriod(scope: BudgetScope | undefined): scope is PeriodScope {
  return scope !== undefined && scope !== 'request';
}

/**
 * The unbroken run of activity leading up to now.
 *
 * Walked from the latest activity backwards. Ordered by when a run *ended*, so
 * a long one overlapping several short ones still joins them together.
 */
function currentSession(entries: readonly SpendEntry[], now: number): readonly SpendEntry[] {
  const session: SpendEntry[] = [];
  let reach = now;

  for (const entry of [...entries].sort((a, b) => lastActivity(b) - lastActivity(a))) {
    if (reach - lastActivity(entry) > SESSION_IDLE_MS) break;
    session.push(entry);
    reach = Math.min(reach, entry.startedAt);
  }
  return session;
}

function lastActivity(entry: SpendEntry): number {
  return entry.settledAt ?? entry.startedAt;
}

function total(entries: readonly SpendEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.amount, 0);
}
