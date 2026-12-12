/**
 * Telemetry schema and migrations.
 *
 * An ordered list applied in sequence, tracked by SQLite's `user_version`
 * pragma. Migrations are forward-only and idempotent, so applying the list to a
 * fresh database and to one at any earlier version reaches the same place; and
 * never destructive on upgrade -- a migration may add tables, columns and
 * indexes, but may not drop recorded history to make a schema tidier.
 *
 * Every text column holds an enumerated value, a hash, or an already-redacted
 * summary. None is intended to hold a prompt, a model response, source code or
 * an absolute path, and the record types do not carry those fields at all.
 */

/** One forward migration. */
export interface Migration {
  readonly version: number;
  readonly description: string;
  readonly statements: readonly string[];
}

/**
 * The migration list.
 *
 * Append only. Editing a released migration would leave existing databases in a
 * state no version number describes.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'initial schema: requests, routing, attempts, events, escalations, outcomes',
    statements: [
      `CREATE TABLE IF NOT EXISTS requests (
        request_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        task_type TEXT NOT NULL,
        scope TEXT NOT NULL,
        prompt_length INTEGER NOT NULL,
        prompt_hash TEXT NOT NULL,
        ambiguity REAL NOT NULL,
        risk REAL NOT NULL,
        reasoning_requirement REAL NOT NULL,
        novelty REAL NOT NULL,
        repository_hash TEXT NOT NULL,
        primary_language TEXT,
        file_count INTEGER NOT NULL,
        is_monorepo INTEGER NOT NULL,
        analysis_level INTEGER NOT NULL,
        context_requirement INTEGER NOT NULL,
        estimated_input_tokens INTEGER NOT NULL,
        estimated_output_tokens INTEGER NOT NULL
      )`,

      `CREATE TABLE IF NOT EXISTS routing_decisions (
        request_id TEXT PRIMARY KEY,
        selected_model_id TEXT,
        outcome TEXT NOT NULL,
        static_tier_prior TEXT NOT NULL,
        minimum_success_probability REAL NOT NULL,
        max_risk REAL NOT NULL,
        request_budget REAL,
        currency TEXT NOT NULL,
        budget_exceeded INTEGER NOT NULL,
        candidate_count INTEGER NOT NULL,
        excluded_count INTEGER NOT NULL,
        decided_at INTEGER NOT NULL
      )`,

      `CREATE TABLE IF NOT EXISTS routing_candidates (
        request_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        tier TEXT NOT NULL,
        success_probability REAL NOT NULL,
        expected_total_cost REAL NOT NULL,
        initial_cost REAL NOT NULL,
        risk REAL NOT NULL,
        estimated_latency_seconds REAL NOT NULL,
        viable INTEGER NOT NULL,
        selected INTEGER NOT NULL,
        used_tier_default INTEGER NOT NULL,
        PRIMARY KEY (request_id, model_id)
      )`,

      `CREATE TABLE IF NOT EXISTS attempts (
        request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        model_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        adapter_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        failure_type TEXT,
        error_summary TEXT,
        cost REAL NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cached_input_tokens INTEGER,
        tool_calls INTEGER NOT NULL,
        tool_failures INTEGER NOT NULL,
        files_changed INTEGER NOT NULL,
        struggle_score REAL NOT NULL,
        model_attributable_struggle REAL NOT NULL,
        PRIMARY KEY (request_id, attempt_index)
      )`,

      `CREATE TABLE IF NOT EXISTS execution_events (
        request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        sequence INTEGER NOT NULL,
        kind TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        tool TEXT,
        ok INTEGER,
        path TEXT,
        PRIMARY KEY (request_id, attempt_index, sequence)
      )`,

      `CREATE TABLE IF NOT EXISTS escalations (
        request_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        action TEXT NOT NULL,
        from_model_id TEXT NOT NULL,
        to_model_id TEXT,
        failure_type TEXT,
        reason TEXT NOT NULL,
        limit_reached TEXT,
        at INTEGER NOT NULL,
        PRIMARY KEY (request_id, sequence)
      )`,

      `CREATE TABLE IF NOT EXISTS outcomes (
        request_id TEXT PRIMARY KEY,
        syntax_valid INTEGER,
        lint_passed INTEGER,
        build_passed INTEGER,
        tests_passed INTEGER,
        task_criteria_met INTEGER,
        user_accepted INTEGER,
        user_cancelled INTEGER NOT NULL,
        user_reprompted INTEGER NOT NULL,
        user_reverted INTEGER NOT NULL,
        manual_edit_required INTEGER NOT NULL,
        escalation_count INTEGER NOT NULL,
        models_used TEXT NOT NULL,
        total_cost REAL NOT NULL,
        currency TEXT NOT NULL,
        total_latency_ms INTEGER NOT NULL,
        failure_type TEXT,
        success_score REAL,
        evidence REAL NOT NULL,
        model_attributable INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL
      )`,

      `CREATE TABLE IF NOT EXISTS user_signals (
        request_id TEXT NOT NULL,
        signal TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (request_id, signal, at)
      )`,

      `CREATE INDEX IF NOT EXISTS idx_requests_created ON requests (created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_attempts_model ON attempts (model_id)`,
      `CREATE INDEX IF NOT EXISTS idx_outcomes_recorded ON outcomes (recorded_at)`,
    ],
  },
  {
    version: 2,
    description: 'index outcomes by model attribution, for learning queries',
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_outcomes_attributable
         ON outcomes (model_attributable, recorded_at)`,
    ],
  },
  {
    version: 3,
    description: 'learned success statistics (Phase 10)',
    statements: [
      // Stored at the finest granularity only. Coarser views are summed at read
      // time, so one observation is never counted twice and no aggregate can
      // drift out of step with its parts.
      //
      // `observations` is an integer count of real admitted outcomes. Prior
      // pseudo-counts exist only inside the shrinkage arithmetic and are never
      // written here (spec section 2, rule 11).
      `CREATE TABLE IF NOT EXISTS learned_success (
        model_id TEXT NOT NULL,
        task_type TEXT NOT NULL,
        scope TEXT NOT NULL,
        observations INTEGER NOT NULL,
        success_mass REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (model_id, task_type, scope)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_learned_model ON learned_success (model_id)`,
    ],
  },
  {
    version: 4,
    description: 'prediction/outcome pairs for calibration (Phase 11)',
    statements: [
      // One row per prediction actually made, paired with what happened. This
      // is append-only history: unlike `learned_success`, which is a running
      // summary, calibration needs the individual pairs or the reliability
      // diagram cannot be rebuilt.
      //
      // `source` separates priors from learned estimates. Pooling them would
      // let well-calibrated priors disguise badly calibrated learned
      // predictions, which is the failure the safeguard exists to catch.
      `CREATE TABLE IF NOT EXISTS predictions (
        request_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        task_type TEXT NOT NULL,
        scope TEXT NOT NULL,
        predicted REAL NOT NULL,
        actual REAL NOT NULL,
        source TEXT NOT NULL,
        observations INTEGER NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (request_id, model_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_predictions_source ON predictions (source, at)`,
    ],
  },
  {
    version: 5,
    description: 'shadow policy decisions (Phase 12)',
    statements: [
      // What an alternative policy *would* have chosen. Nothing in this table
      // was ever executed: `shadow_model_id` names a model that was evaluated
      // and not run, which is the whole point of shadow routing.
      //
      // The cost delta is an estimate under the estimates current at the time,
      // never a measured saving — see `src/core/shadow/agreement.ts`.
      `CREATE TABLE IF NOT EXISTS shadow_decisions (
        request_id TEXT NOT NULL,
        policy_id TEXT NOT NULL,
        current_model_id TEXT,
        shadow_model_id TEXT,
        agrees INTEGER NOT NULL,
        estimated_cost_delta REAL,
        success_probability_delta REAL,
        at INTEGER NOT NULL,
        PRIMARY KEY (request_id, policy_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_policy ON shadow_decisions (policy_id, at)`,
    ],
  },
  {
    version: 6,
    description: 'language in the learned-success key (Phase 25)',
    statements: [
      // The static predictor already scores a model differently per language
      // via `ModelSpec.priors.languages`, so a model strong in TypeScript and
      // weak in Rust is separated before any evidence exists. The learned
      // posterior did not separate them: it pooled both into one bucket and
      // shrank the language-aware prior toward a language-blind rate, so
      // learning washed out the one dimension static routing had right.
      //
      // SQLite cannot add a column to a primary key, so the table is rebuilt.
      // Existing rows keep their evidence under 'unknown', which is where a
      // language-blind observation honestly belongs; attributing it to a
      // language nobody recorded would be inventing data.
      `ALTER TABLE learned_success RENAME TO learned_success_v5`,
      `CREATE TABLE learned_success (
        model_id TEXT NOT NULL,
        task_type TEXT NOT NULL,
        scope TEXT NOT NULL,
        language TEXT NOT NULL,
        observations INTEGER NOT NULL,
        success_mass REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (model_id, task_type, scope, language)
      )`,
      `INSERT INTO learned_success
         (model_id, task_type, scope, language, observations, success_mass, updated_at)
       SELECT model_id, task_type, scope, 'unknown', observations, success_mass, updated_at
       FROM learned_success_v5`,
      `DROP TABLE learned_success_v5`,
      `CREATE INDEX IF NOT EXISTS idx_learned_model ON learned_success (model_id)`,
    ],
  },
  {
    version: 7,
    description: 'estimated versus measured attempt cost reconciliation',
    statements: [
      // Kept separate from attempts because SQLite has no idempotent
      // ADD COLUMN. Older attempt rows are intentionally absent: their cost
      // provenance was not recorded, so calling it measured would be false.
      `CREATE TABLE IF NOT EXISTS attempt_cost_reconciliation (
        request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        model_id TEXT NOT NULL,
        estimated_cost REAL NOT NULL,
        cost_source TEXT NOT NULL,
        PRIMARY KEY (request_id, attempt_index)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_attempts_cost_source
         ON attempt_cost_reconciliation (model_id, cost_source)`,
    ],
  },
  {
    version: 8,
    description: 'attribution audit: per-check comparisons and what became of the evidence',
    statements: [
      // Side tables, as migration 7 established: SQLite has no idempotent ADD
      // COLUMN, and a run recorded before this existed has no attribution --
      // which absent rows say correctly, where a defaulted column would not.
      //
      // `scope` is part of the key. Task-level and attempt-level comparisons of
      // the same check answer different questions and routinely disagree, so
      // keying without it would have one silently overwrite the other.
      `CREATE TABLE IF NOT EXISTS attempt_attribution (
        request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        scope TEXT NOT NULL,
        check_name TEXT NOT NULL,
        baseline INTEGER,
        after_run INTEGER,
        attribution TEXT NOT NULL,
        PRIMARY KEY (request_id, attempt_index, scope, check_name)
      )`,

      // One row per run. Nullable only where the fact itself is unknown:
      // `learning_persisted` is null when nothing was attempted, so there is
      // nothing that could have been stored.
      `CREATE TABLE IF NOT EXISTS run_assessment (
        request_id TEXT PRIMARY KEY,
        baseline_mode TEXT NOT NULL,
        baseline_observed INTEGER NOT NULL,
        learning_eligibility TEXT NOT NULL,
        learning_attempted INTEGER NOT NULL,
        learning_persisted INTEGER,
        -- How many attribution rows this run should have. Written first, so a
        -- reader can tell "no comparisons were made" from "the write that
        -- carried them failed" -- the two are indistinguishable from an empty
        -- result, and the two writes are independent.
        attribution_rows INTEGER NOT NULL,
        assessment_version INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL
      )`,

      // Each configured acceptance command, by position in `routing.acceptance`.
      // The comparison above aggregates them into one `acceptance` verdict --
      // correctly, since all of them must pass -- which loses *which* criterion
      // failed. Position is the identity: the command text is configuration and
      // does not belong in telemetry.
      `CREATE TABLE IF NOT EXISTS acceptance_results (
        request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        ordinal INTEGER NOT NULL,
        passed INTEGER,
        PRIMARY KEY (request_id, attempt_index, ordinal)
      )`,

      `CREATE INDEX IF NOT EXISTS idx_assessment_eligibility
         ON run_assessment (learning_eligibility, recorded_at)`,
    ],
  },
  {
    version: 9,
    description:
      'cache tokens priced separately, and the accounting generation that produced a row',
    statements: [
      // A side table, on the precedent migration 7 set: `ALTER TABLE ADD
      // COLUMN` is not idempotent in SQLite, and every migration here must
      // survive being applied twice.
      //
      // Cache reads and writes are their own quantities. Until now a single
      // `cached_input_tokens` column on `attempts` held whichever of the two an
      // adapter happened to report, and pricing treated it as a subset of the
      // input count -- so an execution reporting tens of thousands of cached
      // tokens beside a few dozen ordinary ones was billed for the few dozen.
      // That column keeps its rows: they are real observations of a figure that
      // no longer has a single meaning, and rewriting them would invent
      // precision they never had.
      //
      // `usage_accounting` is the generation of the arithmetic that produced
      // the row. An attempt recorded before this migration has no row at all,
      // which is the honest answer to "under which rules was this measured" --
      // where a defaulted column would have to guess. `reported_cost` is what
      // the agent itself said the execution cost: an independent cross-check on
      // RoutePilot's own figure, never billed from.
      `CREATE TABLE IF NOT EXISTS attempt_usage (
        request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        reported_cost REAL,
        usage_accounting INTEGER NOT NULL,
        PRIMARY KEY (request_id, attempt_index)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_attempt_usage_accounting
         ON attempt_usage (usage_accounting)`,
    ],
  },
  {
    version: 10,
    description: 'spend ledger: what each run claimed, then cost, for budgets that span runs',
    statements: [
      // Not derivable from `outcomes`, which is written when a run finishes. A
      // budget has to see money that is being spent right now, by this process
      // or another, and money spent by a run that was killed before it could
      // record anything. `settled_at` null means exactly that: the amount is
      // still the projection the run claimed before it started.
      `CREATE TABLE IF NOT EXISTS spend_ledger (
        request_id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        settled_at INTEGER,
        amount REAL NOT NULL,
        estimated_amount REAL NOT NULL,
        currency TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_spend_started ON spend_ledger (started_at)`,

      // Seeded from runs already recorded, so upgrading part-way through a
      // month does not hand back a budget that has been partly used. An attempt
      // counts as measured only where its provenance was recorded and says so.
      // OR IGNORE keeps a second application from undoing a later correction.
      `INSERT OR IGNORE INTO spend_ledger
         (request_id, started_at, settled_at, amount, estimated_amount, currency)
       SELECT o.request_id, o.recorded_at - o.total_latency_ms, o.recorded_at, o.total_cost,
              COALESCE((
                SELECT SUM(a.cost) FROM attempts a
                LEFT JOIN attempt_cost_reconciliation r
                  ON r.request_id = a.request_id AND r.attempt_index = a.attempt_index
                WHERE a.request_id = o.request_id
                  AND r.cost_source IS NOT 'reported-usage'
              ), 0),
              o.currency
         FROM outcomes o`,
    ],
  },
];

/**
 * Which generation of the token accounting a cost measurement came from.
 *
 * Bumped when a change makes previously recorded costs incomparable with new
 * ones. Generation 1 priced cached input as a subset of ordinary input and so
 * undercounted every execution that used a cache; generation 2 prices reads,
 * writes and ordinary input separately. `costReconciliation` reads the current
 * generation only, because correcting a price with a measurement taken under
 * different arithmetic is not a correction. An attempt with no `attempt_usage`
 * row predates the stamp and is excluded for the same reason.
 */
export const USAGE_ACCOUNTING_VERSION = 2;

/**
 * Which generation of the attribution rules a stored assessment came from.
 *
 * Statistics gathered before this existed were trained under rules that blamed
 * a model for failures it inherited. They are kept -- discarding a user's
 * history unasked would be worse than labelling it -- and stamped, so nothing
 * later mistakes them for evidence gathered under the current rules.
 */
export const ASSESSMENT_VERSION = 1;

/** The schema version this build expects. */
export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
