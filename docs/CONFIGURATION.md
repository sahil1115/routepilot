# Configuration

RoutePilot is configured by a single JSON file. Everything vendor-specific lives
in it — model names, prices, capabilities, endpoints — because the core is
provider-neutral and must not name a vendor anywhere (an architectural test
enforces this).

A starting point ships at [`config/routepilot.example.json`](../config/routepilot.example.json).
**Copy it and check its prices before relying on them.**

```bash
cp config/routepilot.example.json routepilot.config.json
routepilot config validate
```

---

## Where the file is found

In order:

1. `--config <path>`
2. `$ROUTEPILOT_CONFIG`
3. `routepilot.config.json`, then `.routepilot.json`, in the working directory
4. The bundled example — used only by commands that opt in, and always announced
   on stderr

Validation is strict: an unknown key is an error, not a warning. A typo that
silently did nothing would leave you believing a setting was in force when it
was not.

---

## Shape

```jsonc
{
  "version": 1,
  "providers": [/* who serves models */],
  "models": [/* what can be routed to */],
  "routing": {/* thresholds and limits */},
  "budgets": {/* spending limits */},
  "learning": {/* off by default */},
  "shadow": {/* off by default */},
  "telemetry": {/* local only */},
}
```

---

## Models

A model entry is a **capability profile**: what it costs, how large its context
is, what it can do, and how good it is believed to be at each kind of work.

```jsonc
{
  "id": "anthropic/sonnet-5", // must start with its provider's id
  "providerId": "anthropic",
  "modelId": "sonnet-5", // what the provider calls it
  "displayName": "Claude Sonnet 5",
  "tier": "medium", // cheap | medium | frontier | ultra
  "contextWindow": 500000,
  "maxOutputTokens": 64000,
  "pricing": {
    "inputPerMillion": 3,
    "outputPerMillion": 15,
    "cachedInputPerMillion": 0.3, // cache reads; no discount assumed without it
    "cacheWritePerMillion": 3.75, // cache writes; full input rate without it
    "currency": "USD",
  },
  "capabilities": {
    "toolUse": true,
    "agenticExecution": true,
    "streaming": true,
    "structuredOutput": true,
    "vision": false,
  },
  "latency": { "firstTokenSeconds": 1.0, "outputTokensPerSecond": 95 },
  "availability": "available", // available | degraded | unavailable
  "priors": {
    "skills": { "codeGeneration": 0.87, "debugging": 0.82 },
    "languages": { "typescript": 0.87 },
  },
}
```

### Four token quantities, not two

Ordinary input, cache reads, cache writes and output are billed **separately and
additively**. An agent run carries a large cached context beside a handful of
ordinary input tokens, so the cached figures usually dominate the bill.

Until 2026-09-18 RoutePilot treated the cached count as a _subset_ of
`inputTokens` and capped it there, which priced almost all of a cached context
at nothing — see [limitation 7](../README.md#limitations).

Where a rate is missing, the full input rate applies:

- **no `cachedInputPerMillion`** over-prices reads, which are usually cheaper
- **no `cacheWritePerMillion`** under-prices writes, which are usually dearer

Neither is guessed at. The cache rates in `config/routepilot.example.json` are
derived from the providers' published ratios — reads at a tenth of input, writes
at 1.25x — applied to prices a human typed. Like every other number in that
file, they are unverified against a bill; check them before relying on them.

### Priors are judgements, not measurements

`priors` are your beliefs about a model, expressed as probabilities in `[0, 1]`.
Nine skill dimensions are recognised: `codeGeneration`, `codeEditing`,
`debugging`, `refactoring`, `architecture`, `reasoning`, `testGeneration`,
`documentation`, `multiFileReasoning`.

A **missing** skill is not zero — it means "unknown", and RoutePilot falls back
to the tier's baseline. There is nowhere in a model entry to record a sample
count, deliberately: a configured belief must not be able to dress itself up as
evidence.

Once learning is enabled, observations correct these. The prior never stops
mattering — it is worth twelve observations, so a model observed thirty times
without a failure is still not treated as certain.

### Tiers

`tier` is a coarse capability band used for escalation ordering and as a
tie-break. **It is not a routing rule.** A cheap model that reliably succeeds
wins over a frontier model regardless of tier, because the objective is expected
cost to success.

---

## Fleet

Optional. Restricts RoutePilot to a short list of models you permit it to use.

```jsonc
"fleet": {
  "models": [
    { "id": "anthropic/claude-haiku-4-5", "tier": "cheap" },
    { "id": "anthropic/claude-sonnet-5", "tier": "medium" },
    { "id": "anthropic/claude-opus-5", "tier": "expensive" }
  ]
}
```

**You choose the models. RoutePilot chooses which one runs each task.**

The fleet is an eligibility constraint, not a routing algorithm. Expected-cost
routing, capability checks, budgets, the contextual bandit and escalation all
work exactly as they do without one — they simply operate on your list. Omit
`fleet` entirely and every configured model is routable, as before.

### What it restricts

Everything. The model registry itself is narrowed to the fleet before anything
runs, so initial routing, deterministic routing, bandit exploration, retries,
escalation, provider fallback and recovery all draw from the same restricted
set. There is no path by which a model outside the fleet can be selected.

### Tier is metadata

`tier` is your own label: `cheap`, `medium`, `expensive` or `custom`. It is
reported in explanations and `routepilot status`, and it is **never** used to
order or gate a selection.

In particular, `cheap` does not mean "try first" and `expensive` does not mean
"escalate to". A cheap model may be chosen for a hard task, and an expensive one
immediately, whenever expected cost to success says so. It is deliberately
separate from a model's own `tier` (`cheap | medium | frontier | ultra`), which
is the capability band routing does reason about.

### No pricing here

A fleet entry says only which models are permitted and what you call them. The
`models` array remains the single source of truth for cost. There is no second
pricing system to keep in step.

### Matching, warnings and errors

An entry's `id` matches either a model's `id` or its provider-native `modelId`,
so `claude-haiku-4-5` works without the provider prefix. A `modelId` served by
two providers puts both in the fleet, which is what lets provider fallback stay
inside it rather than dead-ending.

| Situation                                           | Result                                                   |
| --------------------------------------------------- | -------------------------------------------------------- |
| An entry matches no configured model                | **Warning** on stderr; the rest of the fleet still works |
| _No_ entry matches any configured model             | **Error**; routing would have nothing to choose from     |
| Duplicate ids, empty ids, more than 5, fewer than 1 | **Error**                                                |

One mistyped line should not make a fleet unusable, which is why an unknown id
warns. A fleet where nothing resolves is different: the only alternatives are to
fail or to quietly ignore the fleet and route outside it, and failing is the
honest one.

### Limitation: tier is not persisted

The fleet tier is carried on the routing decision and shown in explanations and
status, but it is **not written to the telemetry database**. Adding it would
mean a SQLite migration, which is out of scope for the phase that introduced
the fleet. Selected model ids are recorded as they always have been.

---

## Routing

```jsonc
"routing": {
  "minimumSuccessProbability": 0.85,  // below this, a model is not selectable
  "maxRisk": 0.5,
  "maxLatencySeconds": 900,
  "maxEscalationsPerTask": 2,
  "maxRetriesPerModel": 1,
  "maxExecutionTimeMs": 900000,       // optional: wall-clock cap across every attempt
  "modelOverrideEnabled": false,      // may the router override an explicit --model?
  "acceptance": [],                   // shell commands proving the task was done
  "baseline": "observe"               // validate before the run, so a pre-existing
                                      // failure is not blamed on the model
}
```

### `baseline` — telling a pre-existing failure from a new one

Before the agent runs, RoutePilot validates the workspace with the repository's
own checks, and compares that against the same checks afterwards.

Without it, "the tests are failing" is all RoutePilot can see, and it has no way
to know whether the model caused that. It used to assume the repository was
healthy beforehand — so a repository that arrived with one failing test had that
failure blamed on the model, bought an escalation to a more expensive model that
could not possibly fix it, and trained the router to think less of a model that
had done nothing wrong.

| Value                   | Behaviour                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `"observe"` _(default)_ | Runs the comparable checks before execution. Costs one extra pass of your build and test commands; no extra model spend. |
| `"skip"`                | Runs nothing beforehand. Faster, and every attribution stays **unknown** — which is not the same as "healthy".           |

Acceptance criteria are deliberately excluded from the baseline. A criterion
describes the task being asked for, so it is _expected_ to fail before the run —
"fix the login bug" ships a check that proves the bug is there. Comparing it
against a baseline would turn the evidence of success into a regression.

#### What it costs

One extra pass of your build and test commands per task. That is wall-clock, not
model spend: no provider is called, so it costs time rather than money. How much
time is entirely your suite's — RoutePilot has not measured it against any real
repository.

Two further costs, stated plainly:

- **Your commands run twice, side effects and all.** RoutePilot does not
  establish that they are free of them. See
  [SECURITY.md](SECURITY.md#baseline-validation-runs-your-commands-a-second-time).
- **Some baselines are never used.** A task RoutePilot classifies as explanation
  or investigation is baselined anyway, and if the agent then changes nothing
  there is no post-run validation to compare against, so that pass bought
  nothing.

#### Why it is not skipped automatically

The obvious optimisation — skip the baseline when the task looks like it will not
change anything — was considered and rejected. The plan RoutePilot draws up says
what it will check _if_ nothing changes; it does not say nothing _will_. An
explanation task that unexpectedly edits files still gets validated afterwards,
and skipping its baseline would remove attribution at precisely the moment the
prediction turned out to be wrong — silently, and only in the case where it
mattered.

Trading correctness for speed on an unverifiable guess is the wrong direction for
a component whose entire purpose is to stop RoutePilot asserting things nobody
checked. `"skip"` remains available as an explicit, informed choice.

`modelOverrideEnabled` defaults to **false**. An explicit choice is a decision,
not a hint.

`maxEscalationsPerTask`, `maxRetriesPerModel` and `maxExecutionTimeMs` are the
limits `routepilot run --execute` applies during execution. Until Phase 24 the
first two were validated and then ignored in favour of built-in defaults.

#### Two retry limits, not one

`maxRetriesPerModel` is the **orchestration** limit: how many times RoutePilot
re-prompts the same model after classifying a failure. Beneath it the adapter
registry has its own **transport** limit, which re-runs the agent on provider,
environment, tool and flaky failures before returning at all. The two are
deliberately separate — one reacts to a judged failure, the other to a call that
did not land — and `maxRetriesPerModel` does not bound the second.

The practical consequence is that one attempt can cost more than one execution.
Those executions are now summed into the attempt's cost, so the request budget
sees the real total. Where only some of them reported their tokens the sum is a
floor rather than a measurement, is recorded as `partial-usage`, and is excluded
from cost calibration rather than being reconciled as though it had been
measured.

### Which checks a run is judged by

There is nothing to configure. RoutePilot reads what the workspace root declares:

| found                  | syntax                | build            | tests              |
| ---------------------- | --------------------- | ---------------- | ------------------ |
| `package.json` scripts | `typecheck`           | `build`          | `test`             |
| `go.mod`               | `go vet ./...`        | `go build ./...` | `go test ./...`    |
| `Cargo.toml`           | `cargo check --tests` | `cargo build`    | `cargo test`       |
| a mention of pytest    | every `.py` is parsed | none             | `python -m pytest` |

`routepilot run "<task>"` without `--execute` lists the ones it found. Which of
them run depends on the task: a rename does not pay for a full build. A
repository holding several kinds of project has the checks of all of them run,
and all must pass.

pytest is used when the repository mentions it: `pytest.ini`, a `conftest.py`, or
its name in `pyproject.toml`, `setup.cfg`, `tox.ini`, a `Pipfile` or a
requirements file. It runs with the activated virtual environment, else `.venv` or
`venv` in the workspace, else the Python on the path. If that Python cannot
import pytest the run says so and goes on without it, because a missing pytest
exits exactly as a failing suite does.

A command that finds no tests has proved nothing. `go test` and `cargo test`
exit 0 in a project without any, and that is reported as not run, not as passed.

Only the workspace root is read, so for a project in a subdirectory pass
`--root`. Everything else, `unittest` and Java and .NET included, needs
`acceptance`, below.

### `acceptance` — proving the task was actually done

Every other check is hygiene or regression: syntax, lint, build, the existing
test suite. All of them pass for a change that compiles, breaks nothing, and
does entirely the wrong thing. `acceptance` is where you say what _this_ task
had to achieve.

```jsonc
"acceptance": [
  "npm run test -- --grep 'invoice totals'",
  "curl -s localhost:3000/health | grep -q ok"
]
```

Rules:

- **All of them must pass.** One failure fails the run, and the failure is
  classified as `weakness.acceptance-failed`, which can escalate.
- **A criterion that could not run leaves the run `unverified`**, never
  `succeeded`. A command that is missing establishes nothing, and the run says
  so rather than falling back on the other checks.
- **They are the only thing that sets `taskCriteriaMet`.** Nothing else in
  RoutePilot claims the task did what was asked; without acceptance commands
  that dimension stays `null`. See [LEARNING.md](LEARNING.md).
- They run in the workspace, after execution, alongside the other checks.
- **They are excluded from baseline comparison.** A criterion describes the task
  being asked for, so it is expected to fail before the run; `FAIL` then `PASS`
  is the evidence of success, not a regression.

#### Why this matters for "fix the failing test"

Without acceptance commands, RoutePilot cannot tell these two situations apart:

|                               | Before           | After       | What it means               |
| ----------------------------- | ---------------- | ----------- | --------------------------- |
| You asked it to fix the suite | `npm test` fails | still fails | the task was not done       |
| The suite was failing already | `npm test` fails | still fails | nothing to do with the task |

Both look identical to a comparison of check results, because the checks are the
same and so are the verdicts. The difference is _intent_, which lives in your
head and in the task text, not in an exit code.

RoutePilot errs toward not spending. A check that was already failing does not,
on its own, buy a more capable model — otherwise every repository with one
unrelated red test would pay for an escalation on every task. So in the first row
above it reports what it saw and asks, rather than escalating.

An acceptance command resolves it. It states what _this_ task had to achieve, so
a failure is attributable to the attempt even though the regression suite was
red the whole time — and that failure does escalate.

> **These are run through a shell**, so pipes, `&&` and redirection work — and
> so do shell metacharacters generally. Configuration is discovered from the
> working directory, so a repository can ship these commands. Read
> [SECURITY.md](SECURITY.md#process-execution) before running RoutePilot in a
> repository you would not run `npm test` in.

---

## Cost calibration

Every routing decision multiplies by a projected cost, and that projection is
two guesses stacked: how many tokens a task will take, and what a token costs.
Either being wrong produces confidently wrong routing however good the success
model is.

Where an adapter reports token usage, RoutePilot records what an attempt was
projected to cost and what that usage actually priced at, and corrects the
projection from the difference.

**It measures token-estimate error, not price error.** Both sides of the ratio
are priced with the same configured table, so the price cancels out — double
your prices and projection and outcome double together. What survives is the
gap between estimated and actual token counts, which is the coarser guess.
Detecting a stale _price_ would need a source of truth for what you were
actually charged, which no adapter reports; that is a separate factor and is
not implemented.

```jsonc
"costCalibration": {
  "enabled": true,               // on by default; inert until there is evidence
  "minimumMeasuredAttempts": 5,  // below this, no factor moves anything
  "confidence": 1.64,            // standard errors of headroom; 1.64 is one-sided 95%
  "maxFactor": 3                 // ceiling, so one bad run cannot exclude a model
}
```

### It prices at the upper bound, not the mean

The mean is the best guess; it is not the safe one. Under-pricing a model routes
work to it on a budget that will not hold, and the overspend is discovered after
the money is gone. Over-pricing at worst routes to a dearer model that was
affordable anyway. So the factor is:

```
factor = mean(actual / estimated) + confidence x (stdDev / sqrt(n))
```

With few measurements that interval is wide and the correction is cautious in
the expensive direction. As measurements accumulate it narrows onto the truth,
so a model that genuinely costs _less_ than its listed price is eventually
corrected downward too. The conservatism is in the bound, not in a refusal to
ever lower a price.

### What it will not do

- **Move anything below `minimumMeasuredAttempts`.** One surprising invoice is
  not a correction factor.
- **Count an attempt whose usage was never reported.** Some agents report none
  at all; counting those would compare a number with itself and drag every
  factor toward 1.
- **Exceed `maxFactor`**, or produce a zero or negative price from corrupt data.
- **Mix measurements taken under different accounting.** Every measurement is
  stamped with the generation of the token arithmetic that produced it, and only
  the current generation is read. Attempts recorded before 2026-09-18 priced a
  cached context as though it were nearly free, so they are excluded rather than
  rewritten — the separate token counts needed to repair them were never stored.
  A database from an earlier version keeps its history and starts gathering
  comparable measurements from the next run.

A correction that moved a decision is named in `routepilot route --explain`, so
a projection that differs from your price table says why.

### A correction can change the route while a competitor is unmeasured

Correction is per model, and a model is only corrected once it has
`minimumMeasuredAttempts` of its own. So a decision can compare one model's
corrected price with another's raw projection — and those are not like with
like.

> **The numbers in this section are undercounts.** When they were measured,
> cached input tokens were priced as a subset of ordinary input instead of in
> addition to it, so most of a cached context cost nothing in RoutePilot's
> arithmetic. The real ratios are larger than 4.03x and 1.39x, and which model
> was cheaper is not established. The uneven-comparison problem the section
> describes is unaffected: it is about correcting one model and not another.

This was observed on a real task on 2026-09-16. Haiku ran five times, its
measured spend came in at **4.03x** its projection, and its price was corrected
(capped at 3x). Sonnet had run once, at **1.39x**, and stayed uncorrected. The
next decision switched from Haiku to Sonnet. That switch happened to be right —
Sonnet cost $0.0182 against Haiku's $0.0263 average, because Haiku wrote roughly
2.8x the output tokens for the same task — but it rested on an uneven
comparison, and a task where Sonnet was just as underestimated would have
switched to the dearer model.

When that happens, `routepilot route --explain` now says so:

```
Uneven cost comparison: measured spend corrected anthropic/haiku-4-5 (5 measured
runs) but not anthropic/sonnet-5 (1 measured run). Uncorrected estimates are raw
projections and may be low by a different margin.
```

It is **stated, not compensated for.** The obvious fix — give the unmeasured
model the other models' average correction — chooses the dearer model on the
very data that surfaced this, because the error is model-specific: the same
task was projected 4x too low for one model and 1.4x too low for the other.
Token projections cannot see how verbose a particular model is inside an agent
loop, and no single multiplier recovers that.

The cap has a cost too. A model measured at 4.03x and priced at 3x is still
projected below what it actually costs.

Unlike exploration, this spends nothing to learn — it re-reads what was already
paid — which is why it defaults to on.

---

## Budgets

```jsonc
"budgets": {
  "currency": "USD",
  "request": 1.0,
  "session": 10.0,
  "daily": 25.0,
  "monthly": 300.0,
  "onExceeded": "ask"                 // ask | stop | allow-fallback
}
```

An absent limit means "not limited at this scope", never zero.

`request` bounds two things. At routing time, no model whose expected total
cost to success exceeds it is selected. At execution time it becomes the cap on
total spend across every attempt, retry and escalation of the run, and the next
attempt is not started if it is projected to take the total past it.

`session`, `daily` and `monthly` bound every run together:

| scope     | what counts towards it                                                |
| --------- | --------------------------------------------------------------------- |
| `session` | an unbroken stretch of runs; an hour without one starts a new session |
| `daily`   | runs started since local midnight                                     |
| `monthly` | runs started since local midnight on the first                        |

Whatever the tightest of them has left becomes the budget for the next task when
it is less than `request`. The router then does what it does with any budget: it
prefers a model that fits, so running low moves work to cheaper models before it
stops work, and a model that costs nothing still runs on a day whose budget is
gone. `--budget` replaces `request` only; it cannot raise a wider limit.

Each run claims its projected cost before the agent starts, and the claim
becomes the real cost when it finishes. So runs started in parallel cannot all
take the same headroom, and a run you interrupt still counts, at its projection.

`routepilot spend` shows where every period stands and what each model cost this
month.

The totals come from the local telemetry store, which by default is shared by
every repository on the machine: the limits are yours, not one project's. Give a
project its own `telemetry.storagePath` to count it separately. **With telemetry
off, or on Node older than 22.5, there is no record to count against.** Under
`"onExceeded": "stop"` a run is then refused, because a hard limit cannot be
kept blind; otherwise it proceeds and says the budgets were not applied.

RoutePilot never silently exceeds a budget. The one way past it is an explicit
`--model` whose estimate is over the request budget, or over what a wider budget
has left, and `onExceeded` decides what happens then:

| `onExceeded`     | `routepilot run --execute --model X`                                  |
| ---------------- | --------------------------------------------------------------------- |
| `stop`           | refuses, exit code 3, naming the model, the estimate and the budget   |
| `ask`            | refuses the same way, and names `--allow-over-budget` as the override |
| `allow-fallback` | executes, and prints the overspend in the run's outcome               |

There is no interactive prompt: the CLI is scripted, so `ask` means "refuse
until told otherwise on the command line". A plan (without `--execute`) shows
the over-budget marker and refuses nothing.

---

## Learning

Off by default. See [LEARNING.md](LEARNING.md).

```jsonc
"learning": {
  "enabled": false,
  "minimumTrainingSamples": 200,
  "calibration": {
    "minimumSamples": 50,
    "maxExpectedCalibrationError": 0.15,
    "maxCalibrationError": 0.3,
    "minimumBrierSkillScore": 0.02,
    "requireCalibration": false
  },
  "exploration": {
    "enabled": false,
    "minimumObservations": 200,
    "maxRisk": 0.3,
    "maxCostPremium": 0.25,
    "optimism": 1.5
  }
}
```

Learning needs telemetry: with `telemetry.enabled` false there is nothing to
learn from, and routing runs on priors — a fully supported way to operate.

---

## Shadow policies

Off by default. See [EVALUATION.md](EVALUATION.md).

```jsonc
"shadow": {
  "enabled": false,
  "policies": ["priors-only", "cheapest-first", "strongest-first"]
}
```

Costs nothing to run — no shadow policy ever executes a model — and writes one
row per policy per request. An unknown policy id is a validation error.

---

## Telemetry

> **Storing telemetry needs Node 22.5 or newer.** RoutePilot itself requires
> only Node 20.11: routing, analysis, escalation and the CLI all work there.
> The local store is built on `node:sqlite`, which arrived in Node 22.5, so on
> an older runtime telemetry degrades to a store that records nothing and says
> so by name. Nothing crashes and no task fails — the system is required to work
> with telemetry disabled (spec section 2, rule 17), and this is that path taken
> automatically.
>
> The same applies to the VS Code extension: hosts before VS Code 1.96 ship
> Node 20, so history is unavailable there for the same reason and with the same
> message.

```jsonc
"telemetry": {
  "enabled": true,
  "privacyMode": "strict",            // strict | debug
  "storagePath": "~/.routepilot"      // optional
}
```

Local SQLite, never uploaded. See [PRIVACY.md](PRIVACY.md).

---

## Credentials

Never in the configuration file. A provider names an environment variable:

```jsonc
{ "id": "anthropic", "auth": { "kind": "apiKey", "envVar": "ANTHROPIC_API_KEY" } }
```

`routepilot status` reports whether the variable is set. It never prints the
value.

---

## Editor settings

The VS Code extension reads a few settings, and they may only make RoutePilot
**more** careful — a workspace `settings.json` arrives with a repository and is
not trusted to widen a limit. See [EXTENSION.md](EXTENSION.md).

---

## Limitations

1. **Prices are yours to verify.** The example file's numbers were written from
   public pricing at a point in time and are not checked against any provider.
   A wrong price produces confidently wrong routing.
2. **Session, daily and monthly budgets bound what is started, not what is
   running.** An agent mid-task cannot be stopped, so a run that costs more than
   projected can take a period past its limit, and runs in parallel can each do
   so: they claim projections, not actual costs. Runs recorded before 0.9.10
   undercounted cached tokens and are counted as recorded. The VS Code extension
   routes without reading these budgets.
3. **`priors` are guesses until learning has data**, and learning is off by
   default. Out of the box, every routing decision rests on numbers a human
   typed.
4. **Latency figures are configured, not measured.** They feed the latency cap
   and the overhead ratio in [PERFORMANCE.md](PERFORMANCE.md).
