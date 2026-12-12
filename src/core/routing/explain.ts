/**
 * Decision explanation (spec section 50).
 *
 * Trusting the router requires being able to check its reasoning, so every
 * explanation states the numbers the decision turned on -- including those for
 * the models that were not chosen, and why each excluded model was removed.
 *
 * Two honesty rules: probabilities are labelled as estimates from priors,
 * because that is what they are until observations exist (section 39); and when
 * an estimate came from a tier default rather than a declared prior, the
 * explanation says so, lest a precise-looking number read as a grounded one.
 */

import { describeBudget, isPeriod } from '../budget/period-budgets.js';
import type { ModelEvaluation, RoutingDecision } from '../types/routing.js';

/** Maximum candidates listed before the rest are summarised. */
const MAX_LISTED_CANDIDATES = 6;

/** Maximum exclusions listed before the rest are summarised. */
const MAX_LISTED_EXCLUSIONS = 8;

/** Render a decision as a list of explanation lines. */
export function explainDecision(
  decision: Omit<RoutingDecision, 'explanation' | 'exploration'>,
): string[] {
  const lines: string[] = [decision.reason];

  if (decision.overrodeExplicitRequest) {
    lines.push(
      'The explicitly requested model could not run this task, and model override is enabled, ' +
        'so a substitute was chosen.',
    );
  }

  if (decision.budgetExceeded) {
    lines.push(
      `This selection exceeds the ${
        isPeriod(decision.policy.budgetScope)
          ? describeBudget(decision.policy)
          : `request budget of ${formatMoney(decision.policy.requestBudget, decision.policy.currency)}`
      }. ` + 'It was permitted because the configured behaviour is "allow-fallback".',
    );
  }

  if (decision.evaluations.length > 0) {
    lines.push('');
    lines.push('Candidates considered (estimates from configured priors, not measurements):');
    for (const candidate of decision.evaluations.slice(0, MAX_LISTED_CANDIDATES)) {
      lines.push(describeCandidate(candidate, decision));
    }
    const remaining = decision.evaluations.length - MAX_LISTED_CANDIDATES;
    if (remaining > 0) {
      lines.push(`  … and ${String(remaining)} more eligible candidate(s).`);
    }
  }

  const uneven = describeUnevenCorrection(decision.evaluations);
  if (uneven !== null) {
    lines.push('');
    lines.push(uneven);
  }

  if (decision.excluded.length > 0) {
    lines.push('');
    lines.push('Excluded before scoring:');
    for (const exclusion of decision.excluded.slice(0, MAX_LISTED_EXCLUSIONS)) {
      lines.push(`  ${exclusion.modelId} [${exclusion.reason}] — ${exclusion.detail}`);
    }
    const remaining = decision.excluded.length - MAX_LISTED_EXCLUSIONS;
    if (remaining > 0) {
      lines.push(`  … and ${String(remaining)} more excluded model(s).`);
    }
  }

  lines.push('');
  lines.push(
    `Policy: minimum success ${percent(decision.policy.minimumSuccessProbability)}, ` +
      `maximum risk ${percent(decision.policy.maxRisk)}, ` +
      `${describeBudget(decision.policy)}, ` +
      `static prior for this task: ${decision.staticTierPrior} tier.`,
  );

  return lines;
}

function describeCandidate(
  candidate: ModelEvaluation,
  decision: Omit<RoutingDecision, 'explanation' | 'exploration'>,
): string {
  const marker = candidate.modelId === decision.selectedModelId ? '->' : '  ';
  const failures = describeFailedConstraints(candidate);

  const parts = [
    `${percent(candidate.successProbability)} success`,
    `${formatMoney(candidate.cost.expectedTotalToSuccess, candidate.cost.currency)} expected total`,
    `${formatMoney(candidate.cost.initial, candidate.cost.currency)} first attempt`,
    `risk ${percent(candidate.risk)}`,
  ];

  if (candidate.escalationTargetId !== null) {
    parts.push(`escalates to ${candidate.escalationTargetId}`);
  }
  if (candidate.usedTierDefault) {
    parts.push('success estimated from a tier default, not a declared prior');
  }
  if (candidate.costCorrection?.applied === true) {
    // A projection that differs from the configured table must say why, or a
    // reader checking the arithmetic against their own prices cannot reconcile
    // it and will reasonably assume the router is wrong.
    parts.push(
      `price corrected ${candidate.costCorrection.factor.toFixed(2)}x from measured spend`,
    );
  } else if (candidate.costCorrection !== undefined) {
    parts.push(`price not corrected: ${candidate.costCorrection.reason}`);
  }
  if (candidate.fleetTier !== undefined) {
    // The user's own label, reported so a decision can be read against the
    // fleet they wrote. It did not influence the ranking above it.
    parts.push(`fleet: ${candidate.fleetTier}`);
  }

  const suffix = failures.length > 0 ? ` — rejected: ${failures.join(', ')}` : '';
  return `${marker} ${candidate.modelId} (${candidate.tier}): ${parts.join(', ')}${suffix}`;
}

/**
 * Warn when some candidates' prices were corrected from measured spend and
 * others were not.
 *
 * The comparison is then uneven. A corrected price has been checked against
 * real invoices; an uncorrected one is still the raw projection, and the
 * projections this was observed on ran low by 1.4x to 4x depending on the
 * model. The decision is not wrong because of that, but it rests on it, and a
 * reader should not have to reconstruct that from the per-candidate lines.
 *
 * Stated rather than compensated for. Filling an uncorrected model with the
 * other models' measured ratio looks like the fix and chose the dearer model
 * on the data that surfaced this -- the error is model-specific, not shared.
 */
function describeUnevenCorrection(evaluations: readonly ModelEvaluation[]): string | null {
  const corrected = evaluations.filter((e) => e.costCorrection?.applied === true);
  const uncorrected = evaluations.filter(
    (e) => e.costCorrection !== undefined && !e.costCorrection.applied,
  );
  if (corrected.length === 0 || uncorrected.length === 0) return null;

  const runs = (e: ModelEvaluation): string => {
    const n = e.costCorrection?.measuredAttempts ?? 0;
    return `${String(n)} measured run${n === 1 ? '' : 's'}`;
  };

  return (
    'Uneven cost comparison: measured spend corrected ' +
    corrected.map((e) => `${e.modelId} (${runs(e)})`).join(', ') +
    ' but not ' +
    uncorrected.map((e) => `${e.modelId} (${runs(e)})`).join(', ') +
    '. Uncorrected estimates are raw projections and may be low by a different margin.'
  );
}

function describeFailedConstraints(candidate: ModelEvaluation): string[] {
  const failures: string[] = [];
  if (!candidate.meetsThreshold) failures.push('below the confidence threshold');
  if (!candidate.withinRisk) failures.push('above the risk limit');
  if (!candidate.withinLatency) failures.push('above the latency limit');
  if (!candidate.withinBudget) failures.push('above the request budget');
  return failures;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

function formatMoney(value: number | undefined, currency: string): string {
  if (value === undefined) return 'unlimited';
  return `${value.toFixed(4)} ${currency}`;
}
