/**
 * Budgets that span runs: what counts towards which period, and what that
 * leaves the router to work with.
 */

import { describe, expect, it } from 'vitest';

import type { SpendEntry } from '../types/spend.js';
import {
  assessSpend,
  describeBudget,
  effectiveBudget,
  SESSION_IDLE_MS,
  tightestPeriod,
  type SpendAssessment,
} from './period-budgets.js';

/** Local noon on the 15th, clear of every period boundary. */
const NOW = new Date(2026, 5, 15, 12, 0).getTime();
const MINUTE = 60_000;

let sequence = 0;
function spent(amount: number, startedAt: number, over: Partial<SpendEntry> = {}): SpendEntry {
  sequence += 1;
  return {
    requestId: `run-${String(sequence)}`,
    startedAt,
    settledAt: startedAt + MINUTE,
    amount,
    estimatedAmount: 0,
    currency: 'USD',
    ...over,
  };
}

function period(assessment: SpendAssessment, scope: string) {
  const found = assessment.periods.find((entry) => entry.scope === scope);
  if (found === undefined) throw new Error(`no ${scope} period`);
  return found;
}

describe('what counts towards a period', () => {
  it('splits spending at local midnight and at the first of the month', () => {
    const assessment = assessSpend(
      [
        spent(1, NOW - 10 * MINUTE),
        spent(2, new Date(2026, 5, 15, 0, 0).getTime()),
        spent(4, new Date(2026, 5, 14, 23, 59).getTime()),
        spent(8, new Date(2026, 5, 1, 0, 0).getTime()),
        spent(16, new Date(2026, 4, 31, 23, 59).getTime()),
      ],
      { daily: 10, monthly: 100 },
      'USD',
      NOW,
    );

    expect(period(assessment, 'daily')).toMatchObject({ spent: 3, remaining: 7 });
    expect(period(assessment, 'monthly')).toMatchObject({ spent: 15, remaining: 85 });
    expect(period(assessment, 'daily').resetsAt).toBe(new Date(2026, 5, 16).getTime());
    expect(period(assessment, 'monthly').resetsAt).toBe(new Date(2026, 6, 1).getTime());
  });

  it('ends a session at the first gap longer than the idle limit', () => {
    const recent = spent(1, NOW - 30 * MINUTE);
    const joined = spent(2, NOW - 80 * MINUTE);
    const earlier = spent(4, NOW - 200 * MINUTE);

    const assessment = assessSpend([earlier, joined, recent], { session: 5 }, 'USD', NOW);

    expect(period(assessment, 'session')).toMatchObject({ spent: 3, remaining: 2 });
    expect(period(assessment, 'session').resetsAt).toBe((recent.settledAt ?? 0) + SESSION_IDLE_MS);
  });

  it('keeps a session together across one long run that overlaps shorter ones', () => {
    // Started three hours ago and only just finished. Ordered by start time the
    // gap before the short run would look like the end of the session.
    const long = spent(5, NOW - 180 * MINUTE, { settledAt: NOW - 5 * MINUTE });
    const short = spent(1, NOW - 20 * MINUTE);
    const before = spent(2, NOW - 200 * MINUTE);

    const assessment = assessSpend([before, short, long], {}, 'USD', NOW);
    expect(period(assessment, 'session').spent).toBe(8);
  });

  it('starts a fresh session with nothing spent and nothing to reset', () => {
    const assessment = assessSpend([spent(9, NOW - 300 * MINUTE)], { session: 5 }, 'USD', NOW);
    expect(period(assessment, 'session')).toMatchObject({ spent: 0, remaining: 5, resetsAt: null });
  });

  it('counts a run that never finished, at what it was projected to cost', () => {
    const killed = spent(3, NOW - MINUTE, { settledAt: null, estimatedAmount: 3 });
    const assessment = assessSpend([killed], { daily: 4 }, 'USD', NOW);

    expect(period(assessment, 'daily').remaining).toBe(1);
    expect(assessment).toMatchObject({ unsettledRuns: 1, estimatedThisMonth: 3 });
  });

  it('names spending in another currency rather than adding or hiding it', () => {
    const assessment = assessSpend(
      [spent(1, NOW - MINUTE), spent(50, NOW - MINUTE, { currency: 'EUR' })],
      { daily: 4 },
      'USD',
      NOW,
    );
    expect(period(assessment, 'daily').spent).toBe(1);
    expect(assessment.otherCurrencies).toEqual(['EUR']);
  });

  it('never reports less than nothing left', () => {
    const assessment = assessSpend([spent(9, NOW - MINUTE)], { daily: 4 }, 'USD', NOW);
    expect(period(assessment, 'daily').remaining).toBe(0);
  });
});

describe('what that leaves one request', () => {
  const day = (amount: number, limits = { daily: 10, monthly: 300 }) =>
    assessSpend([spent(amount, NOW - MINUTE)], limits, 'USD', NOW);

  it('uses the request budget while every period has more than that left', () => {
    expect(effectiveBudget(1, day(2))).toEqual({ requestBudget: 1 });
  });

  it('narrows to the tightest period once less than the request budget is left', () => {
    const budget = effectiveBudget(1, day(9.5));
    expect(budget).toEqual({ requestBudget: 0.5, budgetScope: 'daily' });
    expect(describeBudget({ ...budget, currency: 'USD' })).toBe(
      '0.5000 USD left in the daily budget',
    );
  });

  it('applies a period limit even where no request budget is set', () => {
    expect(effectiveBudget(undefined, day(2))).toEqual({ requestBudget: 8, budgetScope: 'daily' });
  });

  it('adds no limit when none is configured or spending is unknown', () => {
    expect(effectiveBudget(undefined, day(2, {} as never))).toEqual({});
    expect(effectiveBudget(1, null)).toEqual({ requestBudget: 1 });
    expect(tightestPeriod(day(2, {} as never))).toBeNull();
  });
});
