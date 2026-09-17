# Learning

RoutePilot learns exactly one thing: **P(success | features, model)**.

Not a policy, not a value function, not a reward model — a calibrated
probability that replaces a guessed prior with an observed rate, and feeds the
same expected-cost arithmetic that was already deciding routes.

**It is off by default**, and stays off until it has earned the right to be on.

---

## Why only that one number

The routing objective is expected cost to success:

```
expectedTotal(m) = initial(m) + P(fail | m) x recovery(m)
```

Every term except `P` is arithmetic over configured prices. `P` is the only
thing RoutePilot is guessing, so it is the only thing worth learning. A better
`P` improves routing through machinery that already exists.

---

## The model: Beta-Bernoulli with backoff

A prior is treated as if it were `strength` imaginary observations at rate
`prior` (default **12**). Real observations are added:

```
mean = (strength x prior + successMass) / (strength + observations)
```

Three properties follow, and each is asserted in the tests:

- **Zero observations returns the prior exactly.** Not 0.5, not zero.
- **Sparse observations barely move it.** One success against a prior of 0.6
  gives 0.63, not 1.0. A single lucky run cannot promote a model.
- **Enough observations dominate.** The prior's fixed weight is swamped, which
  is what lets learning correct a prior that was simply wrong.

### Backoff, because data is always sparse somewhere

Observations are stored per `(model, task type, scope)` and read back as a
three-level chain:

```
configured prior
  -> this model on OTHER task types      (general competence)
  -> this task type, OTHER scopes        (competence at this kind of work)
  -> this exact bucket                   (competence at exactly this)
```

**The levels partition the data; they do not nest.** Each counts only what the
deeper levels exclude, so every observation enters the chain exactly once and
the three counts sum to the model's total.

The obvious alternative — each level aggregating everything beneath it — would
feed the same evidence through the shrinkage three times and produce confidence
that grew with the depth of the hierarchy rather than with the evidence. That
was an actual bug during development, caught by an invariant test.

---

## Sample counts are real counts

The prior's twelve pseudo-observations exist **only inside the arithmetic**.
They are never reported as data.

`shrinkToPrior` rejects a non-integer observation count outright, because a
fractional sample count is the exact shape a fabricated one would take:
weighting observations by confidence and calling the total a number of
observations. Partial success lives in a separate `successMass` instead.

When observations exist but are not being used, the CLI says so:

```
MODEL                SUCCESS  LEARNED FROM
anthropic/haiku-4-5  56%      80 runs (prior: 56%)
```

A count beside an unchanged probability would otherwise read as though the
number had been learned.

---

## What may be learned from

An outcome is admitted only if **all** of these hold:

- it is **model-attributable** — not a provider outage, environment failure or
  cancellation
- something was actually evaluated (`score !== null`; unknown is not failure)
- the score rests on at least 25% of the possible evidence
- a **substantive check produced a verdict** — a build, a test suite or a
  configured acceptance command, not syntax or lint alone
- **exactly one model was involved** — after an escalation there is no honest
  way to say whose work produced the result

That last rule is a real limitation, not an oversight. Splitting the credit
would be inventing data; assigning it to one model would be worse.

### Why "substantive"

Syntax and lint establish that the code parses and is tidy. Both are equally
true of code that does entirely the wrong thing, so neither is evidence a
_task_ was done. The rule asks whether a build or test suite produced a
**verdict**, not whether it passed — a failing suite is exactly as informative
as a passing one, and admitting only successes would teach the router that
every model always succeeds.

This rule was added because the evidence floor above was not doing the work it
appeared to. `taskCriteriaMet` — "the task did what was asked", 0.2 of the
weight table — used to be derived from the run's own outcome, and `succeeded`
means only "some check produced a verdict and nothing failed". So the dimension
restated the checks rather than adding to them, and a task planning
`['syntax', 'tests']` in a repository with a typecheck script and no test
script cleared the 25% floor on a passing typecheck plus 0.2 of itself. A lone
typecheck trained the router at a score of 1.0.

`taskCriteriaMet` is no longer derived from the run's own outcome. It is set
only by `routing.acceptance` commands — checks the user wrote, which the agent
does not get to grade — and is `null` whenever none are configured or none
produced a verdict.

### The evidence ceiling

Acceptance counts as substantive evidence, alongside a build and a test suite.
It is the user's own command, saying what this task had to achieve, and the
agent does not get to grade it. Until 2026-09-18 it did not count, so a
workspace verified by a task-specific acceptance command and no `npm test`
script could succeed indefinitely and teach the router nothing — the most direct
evidence available was the one kind excluded.

Hygiene still does not count. Syntax and lint are equally true of code that does
entirely the wrong thing.

`userAccepted` is permanently unset — no accept/reject signal exists to produce
it — so the maximum `evidence` a real run can reach is **0.85** with acceptance
commands configured and **0.65** without them, never 1.0. `evidence` is a ratio
against the full weight table, so the 25% floor still bites; but a reported 0.5
means well over half of the reachable evidence.

---

## Two gates before it influences anything

### 1. Enough data

`minimumTrainingSamples` (default **200** per model). Below it the configured
prior is returned untouched — and the observation count is still reported
honestly, because hiding it would misrepresent how much RoutePilot knows.

### 2. Calibrated enough to believe

Learned probabilities are scored against what actually happened, and withdrawn
if they are measurably wrong. See [EVALUATION.md](EVALUATION.md) for the
metrics. Three verdicts:

| verdict      | meaning                      | learning                        |
| ------------ | ---------------------------- | ------------------------------- |
| `trusted`    | measured, within every limit | applies                         |
| `unassessed` | too few predictions to judge | applies (unless proof required) |
| `distrusted` | measured, outside a limit    | **withdrawn; priors restored**  |

`distrusted` **overrides the training minimum**: volume of evidence is not
quality of prediction.

`unassessed` is deliberately not a failure. Requiring proof before activation
would deadlock — predictions only accumulate while learning is active — so the
default is "withdraw on evidence of miscalibration", and `requireCalibration`
gives the strict behaviour to operators who want it.

**`requireCalibration` deadlocks, and now says so.** Until 2026-09-18 an empty
prediction history bypassed the setting entirely: the verdict was hard-coded to
"may apply", so strict mode silently allowed learning until the first prediction
happened to be recorded — the one state the setting exists for. It is now
honoured from the start, which means a strict installation never activates
learning on its own. That is the honest behaviour of the rule as written; if you
want proof before activation, you have to supply predictions from a run where
learning was applied, and there is no supported way to do that yet. Leave it
`false` unless you intend to keep learning off.

---

## Safe exploration (the contextual bandit)

Exploration means deliberately choosing a model RoutePilot does **not** believe
is best, to find out whether it might be. Off by default.

### It is deterministic

Not Thompson sampling. Determinism has been a hard requirement since Phase 3,
and architectural principle 9 forbids randomly selecting an expensive model. An
upper confidence bound gives the same optimism deterministically:

```
UCB = mean + optimism x sqrt( p(1-p) / (concentration + 1) )
```

Every candidate is scored optimistically, **including the exploiting one**. An
earlier version compared each alternative's optimistic cost against the exploit
choice's _expected_ cost, which starves whichever arm is currently preferred —
one arm sat at five observations for three hundred simulated rounds while the
other was "explored" every single time.

### The objective is still cost, not success

Maximising success probability would explore the most expensive model on every
task. Instead the optimistic probability is substituted into the same
expected-cost model, so a candidate is worth trying only if it could plausibly
be **cheaper overall**. Expensive models are therefore rare exploration targets.

### Exploration never happens when

- the task is above `maxRisk`
- the task carries a hazard — `destructive`, `production`, `security`,
  `credentials`, `payments`, `data-migration` — **whatever its risk score says**
- a model was named explicitly with `--model`
- the mode is `production` or `critical`
- there is no budget headroom, or `maxCostPremium` is 0
- there are fewer than `minimumObservations` outcomes
- the calibration safeguard has withdrawn learning

`--mode` **defaults to `production`**. Forgetting the flag suppresses
experiments; it never authorises them. A typo is a hard error.

### It pays for itself, and stops

In simulation over 300 tasks with known true success rates:

| policy           | total cost | successes   | final choice       | experiments |
| ---------------- | ---------- | ----------- | ------------------ | ----------- |
| exploit only     | 44.57      | 270/300     | the **worse** arm  | 0           |
| with exploration | **27.91**  | **293/300** | the **better** arm | **5**       |

37% cheaper, and exploration stopped after round 9 — five experiments out of
three hundred, then commitment. Stable across optimism 1.0 to 2.5.

---

## Where the data lives

Local SQLite, never uploaded. The `learned_success` table holds a model id, a
task type, a scope and three numbers — there is nowhere in it for a prompt, a
path or source text to appear. See [PRIVACY.md](PRIVACY.md).

### Statistics gathered before attribution existed

RoutePilot used to assume a repository was healthy before the agent touched it,
so a suite that was already red was blamed on the model, and trained P(success)
downwards against a model that had done nothing wrong. Any `learned_success` row
written before that was fixed carries some amount of that error.

**Those rows are kept, and they are not repaired.** Both halves are deliberate:

- _Kept_, because discarding someone's accumulated history without being asked
  would be a worse failure than the one it corrects, and because the error is a
  bias of unknown size rather than a known quantity that could be subtracted.
- _Not repaired_, because repairing them is impossible. The comparison that
  would identify which observations were wrong was never made; it is exactly the
  evidence that did not exist. Recomputing from stored outcomes would produce a
  confident-looking number invented after the fact.

Instead, every new assessment is stamped with `assessment_version` in the
`run_assessment` table, so a later reader can tell which generation of the rules
produced a row rather than pooling them and calling the result history. There is
no migration that pretends the old rows were gathered under the new rules.

The practical consequence: on an installation with existing learned statistics,
`minimumTrainingSamples` will be reached partly on observations gathered under
the old rules. Deleting `learned_success` resets that at the cost of every
observation in it, and is a decision for the user rather than for a migration.

### Auditing what a run concluded

Migration 8 adds two tables that record _why_ a run did or did not teach
anything: `attempt_attribution` holds the per-check comparison behind the
verdict, at both task and attempt scope, and `run_assessment` holds whether the
evidence qualified, whether an update was attempted, and whether the store
acknowledged it. `loadRunAudit(requestId)` reads them back.

They answer a question the aggregates cannot: a bucket says a model succeeded
seven times in ten, and says nothing about whether those ten were fairly judged.

---

## Limitations

1. **Learning has never reached its training minimum in a real installation.**
   `routepilot run --execute` does write observations when `learning.enabled` is
   set, so the path is live — but `minimumTrainingSamples` defaults to 200 per
   model, and no installation is known to have gathered that many. Learning is
   therefore inert in practice, and has never been observed to influence a real
   routing decision.
2. **No time decay.** A model whose real performance changes is learned slowly,
   and old observations never expire. Weighting recent outcomes would need a
   clock in the estimate path and would break determinism.
3. **Escalated tasks teach nothing** (see above).
4. **Not contextual in the full sense.** The bandit consumes per-(model, task,
   scope) estimates; it does not fit a model across features, so it will not
   generalise to an unseen context.
5. **Framework is not learned over**, though spec section 38 asks for it.
   Observations are partitioned by model, task type, scope and primary language.
6. **`minimumTrainingSamples` defaults to 200 per model**, which is a great many
   real runs before anything happens. It is configurable, but the default means
   learning is inert for a long time.
