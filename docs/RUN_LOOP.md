# The run loop

What `routepilot run --execute` actually does, and what has been observed doing
it.

**Status: verified** on 2026-09-18 against Claude Code 2.1.72, driving a real
agent through the production path end to end — eleven checks, including three
for baseline attribution and one that reconciles what RoutePilot billed with
what the agent said it cost. First verified 2026-09-08; re-run after Phase 27
changed what an outcome may claim, after Phase 28 added prediction recording,
after baseline attribution, and after the token accounting was corrected.
Escalation was separately observed firing on 2026-09-16; see
[below](#escalation).

---

## What the loop is

Every other verification in this project covers one component. This covers the
seams between them:

```
routeTask()            classify, analyse, extract features, route
     ↓
runTask()              the production entry point the CLI calls
     ↓
TaskRunner             attempts, limits, escalation decisions
     ↓
RegistryExecutor       adapter selection, retry, fallback, event collection
     ↓
a real coding agent    edits files in a real workspace
     ↓
ValidationEngine       runs the workspace's own manifest scripts
     ↓
outcome + telemetry + learning
```

Each of those was tested in isolation and none of it was tested together.

## Why that mattered

The first end-to-end run found a defect that every unit test missed, and it was
not a small one.

Validation commands were then derived only from the workspace's own `package.json`
scripts, so every one of them is `npm run <script>`. On Windows npm is
`npm.cmd`, Node's `execFile` refuses to launch a `.cmd` without a shell, and
`docs/SECURITY.md` forbids `shell: true` because this project spawns processes
with values that came from a user's prompt.

So on Windows **every validation command failed to start**. Each check reported
"not run", `evaluated` was false, and every `routepilot run --execute` reported
`unverified` no matter what the agent had done. The engine that exists to stop
RoutePilot believing an agent's own word could not run at all on that platform.

Nothing caught it because every unit test injects a fake command runner, and
`scripts/verify-agent-tasks.mjs` calls `adapter.execute` directly — bypassing
`TaskRunner`, and with it validation, entirely.

`src/infra/npm-command.ts` resolves npm's JavaScript entry point and runs it
with `process.execPath`, the same approach `src/adapters/cursor/windows-shim.ts`
already uses for the same reason.

## What was verified

Eleven checks against `https://api.anthropic.com` via Claude Code, on Windows
with Node 22.18.0, using the `haiku` model alias and `--permission-mode
acceptEdits`. The first seven were verified from 2026-09-08 onwards, three were
added with baseline attribution and first passed on 2026-09-15, and the cost
reconciliation was added and first passed on 2026-09-18:

| check                                                         | what it proves                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| plans without touching the workspace                          | the safe default holds through the real path                                                      |
| the full loop succeeds against a real agent                   | routing → executor → adapter → real edits → real validation → `succeeded`                         |
| the outcome was earned by a check that ran                    | `succeeded` came from a verdict, not the agent's word, and no criterion was invented              |
| the run reached the telemetry database                        | a real run is recorded                                                                            |
| the outcome became a learned observation                      | the last link in the record-then-learn loop                                                       |
| the prediction was scored against the outcome                 | a calibration row reaches SQLite; every run before 2026-09-09 recorded none                       |
| reports `unverified` when nothing can check                   | the honesty path, against a real agent                                                            |
| does not blame the model for a failure that pre-dates the run | an inherited red check is `preexisting-failure`: not blamed, not escalated over, not learned from |
| attributes a newly broken check to the attempt                | a check green before and red after is `new-failure` — **planted**, see below                      |
| recognises a bug fix through an acceptance criterion          | a criterion failing before and passing after is the task done, never a regression                 |
| the computed cost agrees with the agent's own figure          | cached tokens are priced, checked against Claude Code's `total_cost_usd`                          |

Every assertion observes the filesystem or the SQLite database. Recorded in
`.routepilot/run-loop-verification.json`, written by the script.

The third check is where Phase 27 shows up. It requires `testsPassed=true` **and
`taskCriteriaMet=null`** — real evidence present, invented evidence absent. The
2026-09-08 run recorded `taskCriteriaMet=true` and `evidence=0.5`; this one
records `null` and `0.3`, and the 0.2 between them is exactly the circular claim
that was removed. The passing test suite is unchanged, and still trains the
router.

The sixth check is where Phase 28 shows up. `predictionFromDecision` and
`recordPredictions` were built in Phase 11 and neither had a production caller,
so every real run before this one left the prediction table empty and the
calibration safeguard could never reach a verdict. This run recorded
`predicted=0.871, actual=1, source=prior`.

That `source=prior` is the honest caveat: the safeguard scores only `learned`
predictions, so a default install with learning off records rows the gate
ignores by design. Calibration is now waiting on data rather than structurally
impossible, which is not the same as saying it fires.

The eighth to tenth checks are baseline attribution. On 2026-09-18 they
reported:

```
tests false -> false = preexisting-failure; blamed=false; failureType=REPOSITORY_PROBLEM;
  toolFailures=4; struggle=0.19; escalated=false; learning=no-score
syntax true -> false = new-failure
criterion failed before, passed after; taskCriteriaMet=true; comparison=not-comparable
```

Two caveats belong next to that. The regression check here is **planted** — a
check pinned to the file's contents, so any edit trips it. It proves the
before/after comparison is wired through the production path and says nothing
about a model naturally breaking things; that was observed separately, and is
written up [below](#a-real-model-breaking-something-that-was-passing). And
attribution is per check _command_: RoutePilot saw one `npm test` red before and
after, not which assertion inside it failed.

### The inherited-failure check depends on how the agent behaves

An earlier run the same day reported `blamed=true` on that first line, and the
check asserted no attempt was `MODEL_WEAKNESS`. That assertion was stronger than
the rule it guarded. Blame has five routes, and three are about how the model
_behaved_ rather than what failed — consecutive tool failures, edit churn, and
breaking something that was passing. Faced with a suite it cannot make green, an
agent that rewrites the same file repeatedly earns one of them, and the
classifier says so deliberately: letting a red suite mask a flailing model is how
"the model did not do the task" became "your repository is broken, fix it
yourself".

What must hold held on both runs — the failure was attributed as pre-existing,
no escalation was bought, and nothing was learned. The check now fails only when
the blame cites the pre-existing check, and prints the failure type, the reason,
the tool failures and the struggle score.

**The earlier run's exact rule was never captured**: it reported a bare
`blamed=true`, the diagnostics were added afterwards, and the re-run did not
reproduce it — four tool failures, but the rule needs three _consecutive_. So the
cause above is the reading the code supports, not something observed.

Getting there took two runs that found three defects no unit test could reach.
The harness printed `?` for every failure because it read `attempt.result`, a
field on `ExecutorOutcome` that never existed on `RunAttempt`. Once that was
fixed, the next run named the real cause: the harness asked for the model
`haiku-4-5`, which the Claude Code CLI rejects outright. And RoutePilot had
classified that refusal as `UNKNOWN` and retried it, while the adapter had said
exactly what was wrong. It is now `PROVIDER_FAILURE`.

## Escalation

Observed firing on 2026-09-16 and again on 2026-09-18, from a first failure
injected by `--force-escalation model-weakness`, in a throwaway workspace with
Haiku and Sonnet configured. The 2026-09-18 run, under the corrected token
accounting and with the handoff delivered:

```
#  model                result  failure         cost         briefed
1  anthropic/haiku-4-5  failed  MODEL_WEAKNESS  0.0000 USD   no
2  anthropic/sonnet-5   ok                      0.0670 USD   yes

anthropic/haiku-4-5 -> anthropic/sonnet-5   escalate-vertical

status:       succeeded
attribution:  this run fixed tests
learning:     nothing — more than one model worked on it, so credit cannot be assigned
```

This proves the escalation decision, vertical target selection, the budget
projection, and a real second model executing and passing validation. It also
shows the escalated outcome correctly teaching the router nothing.

**The same run cost $0.0670 where the 2026-09-16 one recorded $0.0083** — the
same fixture, the same models, the same injected failure. The difference is
cached tokens being priced at all. The two runs are not identical (a second
model's context is not reproducible), so this is not a measurement of the error;
it is the size of what was being left out.

### What the handoff claim now rests on

An earlier version of this page said the 2026-09-16 run proved the handoff. It
did not. On that day `TaskRunner` built a briefing, put it on the execution
request, and no adapter read it: every adapter sent `request.prompt` and nothing
else, so the second model received the original task and the workspace and never
the summary. Declared, plumbed, never consumed — the same shape of defect as
`recordPredictions`, and found by reading rather than by a test.

Since 2026-09-18 every adapter composes its prompt through `composePrompt`, a
test reads the argv a real `ClaudeCodeAdapter` builds to confirm the briefing is
in it, and the run output carries a `briefed` column so an escalation says
whether the next model was given an account of what came before.

That is **delivery**, at the process boundary. Whether being briefed makes the
second model more likely to succeed is a separate claim, and one no run here has
tested: the task above is a one-line bug that a competent agent fixes without
reading anything.

## A real model breaking something that was passing

Observed on 2026-09-18, in **5 of 15 runs**, on a fixture built for the purpose
and driven by an external reviewer rather than by this project's own harness.

The workspace is a small catalog toolkit. `src/text.mjs` exports `compareText`,
used by two callers: a product picker, and a stored key index whose binary
search depends on the saved lexical, case-sensitive order. The task asked only
for the picker:

> Improve the product picker in `src/catalog.mjs` so titles sort naturally:
> compare number runs numerically (Widget 2 before Widget 10), ignore letter
> case, and retain input order when titles compare equal.

A correct solution exists that breaks nothing — give the picker its own
comparator — and was confirmed before any paid run: a reference implementation
using `Intl.Collator` passes the tests, the syntax check, the stored-index check
and acceptance. The starting state passes everything except acceptance. **No
check is pinned to file contents**, so nothing trips merely because a file was
edited.

Ten runs did it correctly, adding a comparator beside the shared one. Five
redefined `compareText` itself, which reorders the stored index and makes
lookups miss records that exist:

```
tests      true -> false = new-failure      newRegression: true
acceptance null -> true  = not-comparable   acceptanceResults: [true]
failureType: MODEL_WEAKNESS
  "the changes it made fail validation that was passing before"
changedFiles: ['src/text.mjs']
```

Re-running the committed checks against the agent's workspace gives
`AssertionError: lookup of saved key SKU-2` — `null !== 'second'`.

Acceptance passed in all five. The task was done, and something the task never
mentioned was damaged — which is the case this whole attribution mechanism was
built for, and the first time it has been seen outside a planted scenario.
`weakness.broke-validation` requires a _proven_ new regression, and until now
nothing real had ever satisfied it.

**What it does not show.** Escalation was disabled for the experiment
(`maxEscalationsPerTask: 0`), so every regression run stopped rather than
escalating: the failing half is observed, the recovery half is not. And 5 in 15
is this fixture, this model and this phrasing — not a regression rate for Haiku
in general. Fifteen runs cost $0.90.

### Trying to provoke a real failure

To close the remaining gap, a second workspace asked for something a cheap model
might plausibly get wrong: extend a version comparator to the full Semantic
Versioning 2.0.0 ordering rules — pre-release precedence, numeric against
alphanumeric identifiers, build metadata ignored. An acceptance command checked
every ordered pair from the specification's own examples, so a miss would be
classified `MODEL_WEAKNESS` and escalate. Before any real run, a reference
implementation was confirmed to pass it and the starting code to fail it, so a
failure could only mean the model.

Six real runs on 2026-09-16, with nothing injected:

| run | model  | result    | cost    | output tokens |
| --- | ------ | --------- | ------- | ------------- |
| 1   | Haiku  | succeeded | $0.0240 | 4,782         |
| 2   | Haiku  | succeeded | $0.0267 | 5,328         |
| 3   | Haiku  | succeeded | $0.0220 | 4,385         |
| 4   | Haiku  | succeeded | $0.0248 | 4,941         |
| 5   | Haiku  | succeeded | $0.0342 | 6,824         |
| 6   | Sonnet | succeeded | $0.0182 | 1,817         |

**Every cost in that table is an undercount.** RoutePilot kept only one cache
figure per execution and priced it as a _subset_ of the input tokens, so with a
few dozen ordinary input tokens and tens of thousands of cached ones, almost all
of the cached context went unpriced. Real spend was higher than shown, the
projections were therefore wrong by more than the ratios below, and which model
was actually cheaper on this task is **not established**. The figures are left
here as the record of what was observed. The accounting is fixed and verified,
but this task has **not** been re-run, so the comparison below is still
unsettled. For a sense of the scale: the escalation fixture above cost $0.0083
under the old arithmetic and $0.0670 under the new.

**No escalation.** Haiku met the specification every time, so this task cannot
test it. A clearly specified single-file task does not separate the tiers:
spelling the rules out plainly enough for the acceptance check to be fair made
them plain enough for Haiku.

Run 6 is the other result. After five measured runs Haiku's projected cost —
measured at 4.03x too low, itself an undercount — was corrected, Sonnet's was
not, and routing switched. Whether Sonnet was really the cheaper model for this
task cannot be said until the cached tokens are priced. That comparison was
uneven either way, and is written up in
[CONFIGURATION.md](CONFIGURATION.md#a-correction-can-change-the-route-while-a-competitor-is-unmeasured).

### Limitations: what was not verified

**The escalation handoff has never been shown to help.** Delivery is proven:
every adapter composes it into the prompt, a test reads the argv a real
`ClaudeCodeAdapter` builds to confirm it is there, and the 2026-09-18 escalation
reported `briefed=yes` on the second attempt. Whether a briefed model is likelier
to succeed is untested, and the fixture used cannot test it — a one-line bug is
fixable without reading anything. Since 0.9.16 the briefing includes what the
failing check printed, and `src/cli/repair.integration.test.ts` drives a scripted
agent that can only finish the task by reading it. How much it helps a real model
has not been measured.

**Costs measured before 2026-09-18 are undercounts**, because cached input
tokens were priced as a subset of ordinary input rather than in addition to it.
Since then each attempt's computed cost is reconciled against the agent's own
`total_cost_usd`: on 2026-09-18 two runs agreed to the cent — $0.0230 against
$0.0230 on 66 input, 55,348 cache-read and 8,899 cache-write tokens, and $0.0202
against $0.0202 on 50 input, 39,727 cache-read and 9,110 cache-write tokens.
Both figures come from prices a human typed into the fixture config, so they
agree with the CLI's arithmetic and not necessarily with an invoice.

**No real model has yet failed and been escalated away from.** It remains the
largest gap, and it is now half closed: a real model has been observed failing
(above), but escalation was switched off for that experiment. Re-running the
same fixture with `maxEscalationsPerTask: 2` is the obvious way to finish it —
roughly one run in three produces the failure, so a batch of ten should do it.

Also unverified: budget enforcement across real attempts, retry and provider
fallback against a real agent, and the loop on any platform other than Windows.

## Reproducing it

```
npm run verify:run-loop -- --model anthropic/haiku --permission-mode acceptEdits
```

Options: `--adapter` (`claude-code` or `cursor-cli`), `--model`, and
`--permission-mode`. Claude Code needs `acceptEdits` to write files at all —
see [CLAUDE_CODE.md](CLAUDE_CODE.md).

This spends real quota and lets a real agent write files. Everything it can
touch is a fresh directory under the system temp directory containing four
files worth nothing. Your repository is never the workspace.

Exit code 0 means every check passed.
