/**
 * The telemetry store used when telemetry is disabled.
 *
 * RoutePilot must work with telemetry off (spec section 2, rule 17), so
 * "disabled" is a store that accepts everything and keeps nothing — not a null
 * reference every caller has to check. Callers write records unconditionally;
 * whether they land is a configuration decision made in one place.
 */

import type { PredictionRecord, PredictionStore } from '../core/types/calibration.js';
import type { LearnedStats, LearningStore } from '../core/types/learning.js';
import type { ShadowRecord, ShadowStore } from '../core/types/shadow.js';
import type {
  ModelSpend,
  ReservationResult,
  SpendEntry,
  SpendLedger,
} from '../core/types/spend.js';
import type {
  AcceptanceResultRecord,
  AttributionRecord,
  CandidateRecord,
  EscalationRecord,
  EventRecord,
  ExecutionAttemptRecord,
  OutcomeRecord,
  RequestRecord,
  RoutingRecord,
  RunAssessmentRecord,
  RunAudit,
  RunAuditStore,
  TelemetryStatistics,
  TelemetryStore,
  UserSignalRecord,
  CostReconciliation,
} from '../core/types/telemetry.js';

/** Accepts every record and stores none. */
export class NullTelemetryStore
  implements TelemetryStore, LearningStore, PredictionStore, ShadowStore, RunAuditStore, SpendLedger
{
  readonly enabled = false;

  // Parameters are declared, though unused, so callers type-check against the
  // same signatures whichever store they hold.
  recordRequest(_record: RequestRecord): void {}
  recordRouting(_record: RoutingRecord, _candidates: readonly CandidateRecord[]): void {}
  recordAttempt(_record: ExecutionAttemptRecord): void {}
  recordEvents(_records: readonly EventRecord[]): void {}
  recordEscalation(_record: EscalationRecord): void {}
  recordOutcome(_record: OutcomeRecord): void {}
  recordUserSignal(_record: UserSignalRecord): void {}

  statistics(): TelemetryStatistics {
    return {
      requests: 0,
      attempts: 0,
      outcomes: 0,
      escalations: 0,
      modelAttributableOutcomes: 0,
      totalCost: 0,
    };
  }

  recentRouting(_limit: number): readonly RoutingRecord[] {
    return [];
  }

  recentOutcomes(_limit: number): readonly OutcomeRecord[] {
    return [];
  }

  costReconciliation(): readonly CostReconciliation[] {
    return [];
  }

  /** Always empty: with nothing recorded there is nothing to learn from. */
  loadLearnedStats(): readonly LearnedStats[] {
    return [];
  }

  saveLearnedStats(_stats: readonly LearnedStats[]): boolean {
    return false;
  }

  recordRunAssessment(_record: RunAssessmentRecord): void {}

  recordAttribution(_records: readonly AttributionRecord[]): void {}

  recordAcceptanceResults(_records: readonly AcceptanceResultRecord[]): void {}

  loadRunAudit(_requestId: string): RunAudit {
    // Nothing was stored, so nothing is missing either. An empty audit from a
    // store that records nothing is the truthful answer, not a gap.
    return { assessment: null, attribution: [], acceptance: [], complete: true };
  }

  recordPredictions(_records: readonly PredictionRecord[]): void {}

  /**
   * Always empty.
   *
   * The safeguard reads this as "unassessed", never as "well calibrated" —
   * which is the correct reading, since with nothing recorded there is no
   * evidence either way.
   */
  loadPredictions(): readonly PredictionRecord[] {
    return [];
  }

  recordShadowDecisions(_records: readonly ShadowRecord[]): void {}

  /** Always empty: with nothing recorded there is no agreement to report. */
  loadShadowDecisions(): readonly ShadowRecord[] {
    return [];
  }

  /**
   * Unknown, not zero.
   *
   * Nothing was recorded, so nothing can be said about what was spent. An empty
   * list would tell a budget it was untouched.
   */
  loadSpend(): readonly SpendEntry[] | null {
    return null;
  }

  reserveSpend(): ReservationResult {
    return 'failed';
  }

  settleSpend(): boolean {
    return false;
  }

  spendByModel(): readonly ModelSpend[] {
    return [];
  }

  close(): void {}
}
