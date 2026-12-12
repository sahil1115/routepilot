/**
 * Spending across runs (spec section 16).
 *
 * A request budget is answered by one run on its own. A session, daily or
 * monthly budget is a question about every run together, so it needs a record
 * that outlives the process -- these are the types of that record.
 */

/** Budget scopes wider than one request, narrowest first. */
export const PERIOD_SCOPES = ['session', 'daily', 'monthly'] as const;

/** A budget scope that spans more than one run. */
export type PeriodScope = (typeof PERIOD_SCOPES)[number];

/** Which configured limit a spending figure came from. */
export type BudgetScope = 'request' | PeriodScope;

/** Configured limits for the scopes that span runs. Absent means unlimited. */
export type PeriodLimits = Partial<Record<PeriodScope, number | undefined>>;

/**
 * Money one run claimed, or was found to have spent.
 *
 * Written before the agent starts and corrected when it finishes. A run killed
 * part-way therefore leaves its projection behind rather than nothing: the
 * provider has probably billed for it, and a ledger that forgot interrupted
 * runs would let a budget be exceeded by pressing Ctrl-C.
 */
export interface SpendEntry {
  readonly requestId: string;
  /** Unix epoch milliseconds. A run belongs to the period it started in. */
  readonly startedAt: number;
  /** Null until the run finishes, when `amount` is still the projection. */
  readonly settledAt: number | null;
  readonly amount: number;
  /** How much of `amount` rests on a projection rather than on reported usage. */
  readonly estimatedAmount: number;
  readonly currency: string;
}

/** A claim made before a run starts. */
export interface SpendReservation {
  readonly requestId: string;
  readonly startedAt: number;
  readonly amount: number;
  readonly currency: string;
}

/**
 * What became of a claim.
 *
 * `failed` is its own answer: nothing was written, so whether the run fits is
 * unknown, which is neither permission nor refusal.
 */
export type ReservationResult = 'reserved' | 'refused' | 'failed';

/** What one model cost over a period. */
export interface ModelSpend {
  readonly modelId: string;
  readonly attempts: number;
  readonly amount: number;
  readonly currency: string;
}

/** The record of spending that budgets wider than one request are held against. */
export interface SpendLedger {
  /**
   * Every entry that could count towards a period containing now, or null when
   * spending cannot be read. Null is never an empty list: an unreadable ledger
   * has not shown that nothing was spent.
   */
  loadSpend(since: number): readonly SpendEntry[] | null;
  /**
   * Claim an amount, if `admit` accepts it against what is already recorded.
   *
   * Reading and claiming happen under one write lock. Two runs started together
   * would otherwise each see the same headroom and both take it.
   */
  reserveSpend(
    reservation: SpendReservation,
    since: number,
    admit: (entries: readonly SpendEntry[]) => boolean,
  ): ReservationResult;
  /** Replace a claim with what the run actually cost. */
  settleSpend(requestId: string, amount: number, estimatedAmount: number, at: number): boolean;
  /** Spending per model since a moment, dearest first. */
  spendByModel(since: number): readonly ModelSpend[];
}
