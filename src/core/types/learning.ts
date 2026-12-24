/**
 * Learning types (spec sections 35-37, 39).
 *
 * Learns one thing: P(success | features, model), feeding the same
 * expected-cost arithmetic that already decides routes.
 *
 * Three invariants: sample counts are real observations and never include
 * prior pseudo-counts (rule 11); absent is unknown, not zero; and learning
 * cannot move a decision below `minimumTrainingSamples` (rule 12).
 */

import type { TaskScope } from './features.js';
import type { TaskType } from './task.js';

/**
 * The bucket an observation belongs to.
 *
 * Deliberately coarse: keying on the full feature vector would give every
 * request its own bucket and never accumulate two observations in one place.
 */
export interface LearningContext {
  readonly modelId: string;
  readonly taskType: TaskType;
  readonly scope: TaskScope;
  /**
   * Primary language, or `'unknown'`.
   *
   * Static priors already discriminate by language, so pooling languages would
   * shrink a language-aware prior toward a language-blind rate. Normalised,
   * never a raw path; repository identity is excluded because it would make
   * every bucket a sample of one.
   */
  readonly language: string;
}

/**
 * One admitted outcome, ready to be learned from.
 *
 * Built by the caller, not derived inside the model: attribution is a
 * judgement, and `observationFromOutcome` refuses to credit an escalated task
 * to any single model.
 */
export interface Observation extends LearningContext {
  /** Success in [0, 1]. Fractional: code that builds but fails tests is neither. */
  readonly success: number;
  /** How much of the possible evidence backed that score, in [0, 1]. */
  readonly evidence: number;
}

/**
 * Accumulated evidence for one bucket.
 *
 * Stored at the finest granularity only; coarser views are summed at read time,
 * so nothing is double-counted and no aggregate can drift from its parts.
 */
export interface LearnedStats extends LearningContext {
  /** Real admitted outcomes. Always an integer, never prior pseudo-counts. */
  readonly observations: number;
  /** Sum of `success`, in [0, observations]. Mass, not a mean, so merging is addition. */
  readonly successMass: number;
  /** Last update, for inspection only. Never used in estimation. */
  readonly updatedAt: number;
}

/** One level of the backoff hierarchy, exposed so an estimate can be audited. */
export interface LearnedLevel {
  /**
   * Coarsest first. The four levels are disjoint -- each counts only what the
   * deeper ones exclude -- so every observation enters the chain exactly once.
   */
  readonly level: 'model' | 'task' | 'scope' | 'language';
  /** Real observations aggregated at this level. */
  readonly observations: number;
  /** Observed success rate at this level, or `null` with no observations. */
  readonly observedRate: number | null;
  /** Posterior mean after shrinking this level's data toward the level above. */
  readonly posterior: number;
}

/**
 * A success probability with its provenance: the prior, the posterior, the
 * evidence behind it, and whether any of it changed the answer.
 */
export interface LearnedEstimate {
  /** The probability routing should use. */
  readonly probability: number;
  /** What the static priors alone said. */
  readonly staticProbability: number;
  /** Whether learning moved the estimate. False if disabled, starved, or unchanged. */
  readonly applied: boolean;
  /** Total real observations for this model, across all task types. */
  readonly observations: number;
  /** Per-level breakdown, coarsest first. Empty when learning did not apply. */
  readonly levels: readonly LearnedLevel[];
  /** Why learning did or did not apply, in one phrase. */
  readonly reason: string;
}

/**
 * Persistence for learned statistics.
 *
 * The model holds statistics in memory and writes through, so routing never
 * waits on I/O and a failed write cannot fail a user's task.
 */
/** Whether an outcome may train the router, and if not, which rule refused it. */
export const ADMISSION_REASONS = [
  'admitted',
  /** The failure was not the model's -- an outage, a cancellation, the repository. */
  'not-model-attributable',
  /** Nothing was evaluated, so there is no result to learn from. */
  'no-score',
  /** Something was checked, but too little of it. See {@link MINIMUM_EVIDENCE}. */
  'insufficient-evidence',
  /** Only hygiene ran. See {@link SUBSTANTIVE_CHECKS}. */
  'no-substantive-evidence',
  /** More than one model worked on it, so credit cannot be assigned. */
  'escalated',
  'multiple-models',
  /** It succeeded only after being told which check its first try had failed. */
  'repaired',
  /**
   * The run itself established nothing, so its outcome was never offered.
   *
   * Determined by the caller rather than by {@link admissionReason}, which sees
   * only the outcome record. It is named here so a recorded refusal can always
   * say which rule applied, wherever that rule lives.
   */
  'unverified',
  /** Learning was switched off, so nothing was offered at all. */
  'learning-disabled',
] as const;

/** Whether an outcome may train the router, and if not, which rule refused it. */
export type AdmissionReason = (typeof ADMISSION_REASONS)[number];

/**
 * What became of one run's evidence, as three separate facts.
 *
 * They are separate because they fail separately, and a single "did we learn
 * from this" flag cannot say which. Perfectly good evidence teaches nothing
 * when learning is switched off; an attempted update teaches nothing durable
 * when the write fails; and a refused one never reached either question.
 * Collapsing them makes an audit unable to distinguish "we chose not to" from
 * "we tried and it did not stick".
 */
export interface LearningRecord {
  /** Whether the evidence qualified, and which rule refused it when it did not. */
  readonly eligibility: AdmissionReason;
  /**
   * Whether a learner existed and an update was actually offered to it.
   *
   * False whenever learning is switched off, or the evidence was refused.
   */
  readonly attempted: boolean;
  /**
   * Whether the update is known to have reached durable storage.
   *
   * `null` when nothing was attempted, so there is nothing to have stored. It
   * is never inferred from an update returning: the in-memory buckets are
   * changed before the store is asked, and a failed write is reported and then
   * swallowed.
   */
  readonly persisted: boolean | null;
}

export interface LearningStore {
  /** Whether this store actually persists anything. */
  readonly enabled: boolean;
  /** Load every bucket. Order is not significant; the model sorts. */
  loadLearnedStats(): readonly LearnedStats[];
  /**
   * Insert or replace the given buckets.
   *
   * Returns whether they reached durable storage. A store that persists nothing
   * answers `false`, and so does a write that failed -- SQLite reports such a
   * failure and then swallows it, so without this a caller could only ever
   * assume. "The learner was updated" and "the update survives a restart" are
   * different claims, and telemetry should not make the second on the strength
   * of the first.
   */
  saveLearnedStats(stats: readonly LearnedStats[]): boolean;
}
