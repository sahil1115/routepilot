# RoutePilot

**Choose the cheapest path to success.**

RoutePilot is an intelligent model router for coding agents. Given a task and a
repository, it decides which model should do the work, explains why, and says
what it expects to cost.

> ### Status: honest about what it is
>
> RoutePilot **routes, runs, and edits code**. Every adapter has been driven
> against its real tool, and the whole loop has been driven end to end.
>
> **What works, and how that was shown**
>
> - **Both coding agents are verified against their real tools.** Claude Code
>   2.1.72 and Cursor CLI 2026.09.02 each scored **4/4** on the same fixture
>   suite on 2026-09-04 — fixing a failing test suite, creating a file,
>   declining to fabricate a missing one, and cancelling mid-run. Every
>   assertion observed the filesystem or the process, never the transcript.
> - **The direct HTTP adapter is verified too**, on 2026-09-06 against the
>   Anthropic Messages API: 4/4, including a real streamed request reporting
>   token usage. See [docs/DIRECT_PROVIDER.md](docs/DIRECT_PROVIDER.md).
> - **The whole loop works end to end** (latest run 2026-09-18, 11/11 checks).
>   A real agent fixed a fixture, RoutePilot ran the workspace's own tests, and
>   the run reported `succeeded` with the outcome recorded and learned from —
>   routing, execution, validation, telemetry and learning in one pass. See
>   [docs/RUN_LOOP.md](docs/RUN_LOOP.md).
> - **Spend is measured, not only estimated.** Where an adapter reports token
>   usage, each attempt records what was projected and what it actually cost,
>   and the difference corrects the projection routing acts on — priced at the
>   upper end of a confidence interval, so being wrong costs a dearer model
>   rather than an overspend. Observed correcting a live decision on 2026-09-09.
> - **It will not claim a success it did not check.** A run reports `unverified`
>   rather than `succeeded` when your workspace declares no test, build or
>   typecheck script. RoutePilot never takes the agent's word for it.
> - **And it will not learn from a run it did not really check.** An outcome
>   only trains the router if a build or a test suite actually returned a
>   verdict. A passing typecheck is not evidence a task was done, so it earns
>   the model nothing — the run output says so in as many words.
> - **It will not blame a model for a failure it inherited.** Before the agent
>   runs, RoutePilot runs the workspace's own checks, then compares each one
>   afterwards. Against a real agent on 2026-09-15, a repository that arrived
>   with a failing test had that failure recorded as pre-existing — not blamed
>   on the model, no escalation bought over it, nothing learned from it. A
>   bug-fix acceptance criterion that failed before and passed after was
>   recognised as the task being done.
> - **Escalation has fired with a real escalated attempt** (latest 2026-09-18).
>   A first failure injected by `--force-escalation` escalated vertically from
>   Haiku to Sonnet; the real Sonnet attempt fixed the task and passed
>   validation, was handed a briefing on what came before, and the two-model
>   outcome correctly trained nothing.
> - **The VS Code extension runs in real VS Code** (1.136.0, Node 24.18.1):
>   8/8 extension-host checks, plus 19 against a fake host.
> - **1806 tests across 106 files**, and `npm run gate` maps every quality-gate
>   item to the evidence for it.
>
> **Still in progress**
>
> - **Costs measured before 2026-09-18 are undercounts.** Cached tokens were
>   priced as part of ordinary input rather than in addition to it, so a run
>   carrying a large cached context was billed as nearly free. The arithmetic is
>   fixed, and every real attempt now reconciles RoutePilot's own figure against
>   the agent's `total_cost_usd`: two runs on 2026-09-18 agreed to the cent. The
>   earlier Haiku-versus-Sonnet comparison has **not** been re-run, so which was
>   cheaper on that task is still unsettled.
> - **No real model has yet failed and been escalated away from.** Escalation
>   has only fired from a synthetic first failure. A real model has now been
>   observed failing — on 2026-09-18 Haiku broke a passing check in 5 of 15 runs
>   while completing the task it was given — but escalation was switched off for
>   that experiment, so the recovery half is still unobserved and remains the
>   largest gap.
> - **A real model does break things it was not asked to touch.** In 5 of 15
>   runs on a catalog fixture, Haiku implemented natural-order sorting by
>   redefining a comparator shared with a stored index, breaking lookups that
>   passed beforehand. Acceptance passed in every one: the task was done and
>   something else was damaged. RoutePilot attributed each as `new-failure`,
>   blamed the attempt, and named the reason. The other ten runs added a
>   comparator alongside the shared one and broke nothing.
> - **Claude Code needs a permission mode to write.** With none set it scores
>   2/4, because print mode cannot prompt and every edit is declined. Set
>   `agents."claude-code".permissionMode` to `acceptEdits`. RoutePilot passes no
>   mode by default and will not widen your permissions for you.
> - **One provider protocol ships.** The direct adapter is proven against
>   Anthropic; every other provider needs its own.
> - **Cost correction has changed a real route, but on an uneven comparison.**
>   On 2026-09-16 one model was corrected from five measured runs while its
>   competitor stayed uncorrected on one, and routing switched between them. The
>   switch was right; the comparison behind it was not like with like, and
>   `route --explain` now says when that happens. It measures token-estimate
>   error, not a stale price.
>
> Every one of those is stated wherever it matters, not only here. See
> [Limitations](#limitations).

---

## The idea

Most routers optimise the price of the next request. That is the wrong target.

A model costing $0.02 that fails 40% of the time is more expensive than one
costing $0.07 that fails 10%, once you pay for the retry and the escalation. So
RoutePilot minimises **expected total cost to a successful completion**:

```
expectedTotal(m) = initial(m) + P(fail | m) x recovery(m)

recovery(m)      = retryShare      x retry(m)
                 + escalationShare x escalation(m)

escalation(m)    = expectedTotal(next) x (1 + handoffOverhead)
```

Every term is exposed on the decision, so a route can be checked rather than
taken on trust.

**This does not always favour the cheap model.** With the default recovery
shares, a cheaper model is the dearer path only when its first attempt costs
roughly 85–90% of the alternative's. When a model is _much_ cheaper, trying it
first genuinely is the cheaper expected path even at a mediocre success rate —
which is exactly why `minimumSuccessProbability` exists as a separate
constraint. Expected dollars alone would always gamble, and dollars are not the
only cost of a failure.

---

## How routing works

```
prompt + repository
        |
        v
  classify task          type, scope, risk, hazards, ambiguity
        |
        v
  analyse repository     progressive levels 1-3, cached
        |
        v
  extract features       one vector, no vendor anywhere
        |
        v
  hard filter            context window, capabilities, availability
        |
        v
  score every candidate  P(success), risk, latency, expected cost
        |
        v
  apply policy           threshold, risk cap, latency cap, budget
        |
        v
  cheapest expected path to success
```

Selection is **deterministic**. No clock, no randomness, no iteration over
unordered structures — the same inputs always produce byte-identical decisions,
including the order of every list in the result.

The tier of a model is a tie-break and an escalation ordering. **It is not a
routing rule.** On the specification's own examples the ladder falls out of the
arithmetic:

| task                                             | routes to |
| ------------------------------------------------ | --------- |
| "Rename this variable."                          | cheap     |
| "Add a standard REST endpoint."                  | medium    |
| "Refactor authentication across the repository." | frontier  |

---

## Try it

```bash
npm install
npm run build

# Is RoutePilot ready to work here, and what can it do?
node dist/cli/main.js status

# Choose a model for a task, and see the reasoning
node dist/cli/main.js route "add pagination to the users endpoint" --explain

# Route a task and run it. Plans by default; --execute actually starts an agent
node dist/cli/main.js run "add pagination to the users endpoint"
node dist/cli/main.js run "add pagination to the users endpoint" --execute
# Ctrl-C stops the agent; what it had changed by then can still be undone

# Understand a task and the repository it targets, without routing
node dist/cli/main.js analyze "refactor the auth module"

# Which models can handle a 300k-token agentic task?
node dist/cli/main.js models --context 300000 --require agenticExecution

# What has been spent today, this session and this month, and what is left?
node dist/cli/main.js spend

# Put back exactly what the last run changed, and nothing you changed yourself
node dist/cli/main.js undo --dry-run
node dist/cli/main.js undo

# Are RoutePilot's own success predictions any good?
node dist/cli/main.js calibration

# Would a different policy have chosen differently?
node dist/cli/main.js shadow
```

Without a configuration file the CLI falls back to the bundled example and says
so on stderr. **Check its prices before relying on them.**

Requires Node ≥ 20.11.

---

## Documentation

| document                                  | what it covers                                            |
| ----------------------------------------- | --------------------------------------------------------- |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md)   | how the pieces fit, and the dependency rule               |
| [CONFIGURATION.md](docs/CONFIGURATION.md) | the config file, models, priors, budgets                  |
| [ESCALATION.md](docs/ESCALATION.md)       | failure taxonomy, escalation graph, handoffs              |
| [LEARNING.md](docs/LEARNING.md)           | learning P(success), calibration gating, safe exploration |
| [EVALUATION.md](docs/EVALUATION.md)       | calibration metrics, shadow routing, scenarios            |
| [INTEGRATIONS.md](docs/INTEGRATIONS.md)   | the adapter model and verification status                 |
| [CLAUDE_CODE.md](docs/CLAUDE_CODE.md)     | the Claude Code adapter                                   |
| [CURSOR.md](docs/CURSOR.md)               | the Cursor adapter                                        |
| [EXTENSION.md](docs/EXTENSION.md)         | the VS Code extension, and what is unverified             |
| [PERFORMANCE.md](docs/PERFORMANCE.md)     | measured timings and what was optimised                   |
| [PRIVACY.md](docs/PRIVACY.md)             | what is stored, what never is                             |
| [SECURITY.md](docs/SECURITY.md)           | process spawning, credentials, spending limits            |
| [DEVELOPMENT.md](docs/DEVELOPMENT.md)     | the phase loop, and the rules work is done under          |
| [ROADMAP.md](docs/ROADMAP.md)             | phase-by-phase status                                     |

---

## What is built

| capability                                                                                                   | state                                          |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| Task classification and progressive repository analysis                                                      | working                                        |
| Expected-cost routing with hard constraints and budgets                                                      | working                                        |
| Checks found in `package.json` scripts, `go.mod`, `Cargo.toml` and pytest projects                           | working, **verified with the real toolchains** |
| Ctrl-C stops the agent, records the run and settles its cost                                                 | working on Windows and Linux, macOS untested   |
| Session, daily and monthly budgets enforced across runs, with `spend` to see them                            | working, needs telemetry on                    |
| `undo`: put back what a run changed, leaving your own uncommitted work alone                                 | working, needs a git repository                |
| CLI: `route`, `analyze`, `models`, `providers`, `config`, `status`, `spend`, `undo`, `calibration`, `shadow` | working                                        |
| Failure taxonomy, execution monitor, validation engine                                                       | working                                        |
| Escalation graph with compact handoffs                                                                       | working, **fired from a synthetic failure**    |
| A failed check's output handed to the next attempt, or to the same model when none is stronger               | working, benefit with real models unmeasured   |
| Baseline attribution: inherited failures versus ones a run introduced                                        | **verified against a real agent**              |
| Outcome model and local SQLite telemetry                                                                     | working                                        |
| Learning P(success), with calibration safeguards                                                             | working, **off by default**                    |
| Predictions scored against outcomes for calibration                                                          | working, **inert until learning is on**        |
| Shadow policies and a contextual bandit                                                                      | working, **off by default**                    |
| Task runner joining the whole pipeline                                                                       | working, driven by `routepilot run`            |
| VS Code extension                                                                                            | **verified in real VS Code 1.136**             |
| Agent adapters: Claude Code, Cursor                                                                          | **verified against the real tool**             |
| Agent adapters: direct HTTP                                                                                  | **verified against the real API**              |

---

## Limitations

The ones that would matter most if you were considering using this:

1. **Escalation has never been triggered by a real model failing.** It has
   fired once, on 2026-09-16, from a first failure injected by
   `--force-escalation`: the decision, the vertical target and a real Sonnet
   attempt all worked, and the escalated run taught the router nothing, as it
   should. The handoff was **not delivered** on that run — the briefing was
   built and no adapter read it. Fixed on 2026-09-18, and the escalation re-run
   that day reported `briefed=yes`; whether a briefed model does better is
   untested. What remains unobserved is a
   cheap model genuinely failing a task and a stronger one recovering it. This
   is the largest remaining gap. Cursor also reports no token usage, so its
   costs are estimates rather than measurements.
2. **The loop is verified on Windows, through Claude Code.** The latest run, on
   2026-09-18, passed all eleven checks, including three baseline-attribution
   scenarios and the cost reconciliation — see [docs/RUN_LOOP.md](docs/RUN_LOOP.md). Budget enforcement
   across real attempts, retry and provider fallback against a real agent, and
   any other platform remain unconfirmed.
3. **The direct provider is verified for one provider and one shape.** Anthropic
   only, and a few tokens of plain text — no tool use, no structured output, no
   long or interrupted streams. Every other provider needs its own
   `ProviderProtocol`, and none ships.
4. **Budgets bound what RoutePilot starts, not what is running.** An attempt
   projected past the `request`, `session`, `daily` or `monthly` limit is
   refused, but an agent already running cannot be stopped mid-task, so one that
   costs more than projected can overshoot. A run that finished over its limit
   says so rather than leaving it to an invoice. The three wider limits are
   counted from the local telemetry store: with telemetry off, or on Node older
   than 22.5, they are not enforced, and a run says so (or is refused, under
   `"onExceeded": "stop"`).
5. **Learning is inert in practice.** `run --execute` records outcomes and
   trains the router when `learning.enabled` is set, but a learned estimate is
   only used after `learning.minimumTrainingSamples` outcomes for that model —
   200 by default, configurable — and no installation is known to have reached
   it.
6. **Prices and priors in the example config are typed by a human**, unverified
   against any provider, and wrong ones produce confidently wrong routing.
7. **Costs are measured only where an adapter reports usage, and cached tokens
   were mispriced until 2026-09-18.** Claude Code and the direct provider report
   usage; Cursor reports none, so its figures stay estimates. Worse, cached
   input was priced as a _subset_ of ordinary input rather than in addition to
   it, so an agent run carrying a large cached context was billed as almost
   free: **every cost this project has published is an undercount**, and rows
   recorded before the fix are excluded from cost correction rather than
   repaired. Latency at routing time is an estimate; the duration of an attempt
   that ran is measured.
8. **Cost projections can be wrong by more than 4x, differently per model, and
   correction compares unevenly.** On 2026-09-16 the same task was projected at
   least **4.03x** too cheap for Haiku and **1.39x** too cheap for Sonnet; both
   ratios are floors, because the measured side of them undercounted cached
   tokens (limitation 7). Correction is per model and needs five measured runs,
   so after five Haiku runs its price was corrected (capped at 3x, still below
   its real cost) while Sonnet's was not, and routing switched to Sonnet.
   Whether that was the cheaper choice is **not established**.
   `route --explain` flags an uneven comparison but does not correct
   for it: averaging the other models' error would have picked the dearer model
   on this data. Earlier, on 2026-09-09, six runs came in at 0.68x. See
   [CONFIGURATION.md](docs/CONFIGURATION.md#a-correction-can-change-the-route-while-a-competitor-is-unmeasured).
9. **Semantic verification depends on user-supplied criteria.** Configure
   `routing.acceptance` to run task-specific acceptance commands. All must pass;
   skipped acceptance checks keep the run unverified. The repository's own checks
   are found for Node, Go, Rust and pytest projects, at the workspace root only;
   anything else needs acceptance commands to be checked at all. Without them,
   RoutePilot cannot establish that passing code does what was asked. Hygiene
   checks alone still cannot train the router. These commands run through a
   shell and configuration is discovered from the working directory, so read
   [SECURITY.md](docs/SECURITY.md#process-execution) before using them in a
   repository you did not write. See
   [CONFIGURATION.md](docs/CONFIGURATION.md#acceptance--proving-the-task-was-actually-done).
10. **Baseline attribution works per check command, not per test case.**
    RoutePilot sees `npm test` failing before and after, never which assertion
    inside it failed. Its own regression scenario is _planted_ — a check pinned
    to the file's contents — but a natural regression has now been observed
    separately: on 2026-09-18, in **5 of 15 runs**, Haiku completed a sorting
    task and broke a passing check by changing a comparator shared with code the
    task never mentioned. See
    [docs/RUN_LOOP.md](docs/RUN_LOOP.md#a-real-model-breaking-something-that-was-passing).
    The baseline also runs your checks a second time, with whatever side effects
    they have — see
    [SECURITY.md](docs/SECURITY.md#baseline-validation-runs-your-commands-a-second-time).
11. **Changed files are observed through git, or not at all.** RoutePilot
    compares `git status --porcelain` before and after each attempt, because an
    agent's own list misses anything it edited through a shell command. In a
    workspace that is not a git repository that comparison is unavailable, and
    the run falls back to the agent's account — which can under-report, and the
    count decides whether validation runs.
12. **A strict calibration setting never activates learning.**
    `learning.calibration.requireCalibration` demands proof before learned
    estimates may be used, and predictions only accumulate while they are being
    used. The deadlock is real and now visible: until 2026-09-18 an empty
    history bypassed the setting, so strict mode silently allowed unproven
    learning. Leave it `false` unless you intend to keep learning off.
13. **Adapters serve the providers they declare.** Claude Code is given only
    models whose `providerId` is `anthropic`; anything else is refused before a
    process starts. Widen it with `agents."claude-code".providers` if your CLI
    reaches a provider through a gateway. Cursor declares nothing, so it is not
    restricted — RoutePilot does not know which providers it can reach.

---

## Development

```bash
npm run phase               # the section 72 phase loop: run, check, verdict
npm run gate                # the full quality gate: every check, mapped to evidence
npm run verify              # typecheck -> lint -> format -> test -> build
npm run bench               # performance benchmarks
npm run verify:extension    # the VS Code shell, against a fake host
npm run verify:adapters -- claude-code   # a real tool; plain terminal only
```

### Rules this project holds itself to

- **The core names no vendor.** An architectural test fails the build if any
  file under `src/core` mentions a model, provider or product.
- **Nothing is "supported" until it has been run for real.** Claiming otherwise
  is worse than lacking the feature.
- **Absent is not zero.** A check that did not run is `null`, never `false`. A
  model with no observations has an unknown success rate, not a bad one.
- **Sample counts are real counts.** Prior pseudo-counts never appear as data.
- **Determinism is not negotiable.** No sampling, no clock in a decision.
- **Every limitation gets written down.** A limitation that is recorded is a
  known constraint; one that is not is a future bug.

---

## License

MIT. See [LICENSE](LICENSE).

Copyright (c) 2026 Sahil.
