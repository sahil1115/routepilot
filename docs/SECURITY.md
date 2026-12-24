# Security

RoutePilot spawns processes, reads repositories, spends money and holds no
secrets of its own. This is what it does about each of those.

---

## Process execution

Every external process is spawned with `execFile` and an **argument array** —
never a command string, never a shell.

```ts
// what RoutePilot does
run('git', ['status', '--porcelain=v1', '--', '.'], { shell: false });

// what it never does
exec(`git status ${userSuppliedPath}`);
```

No user-supplied string is ever concatenated into a command line, so there is no
shell metacharacter to escape and no injection to get wrong (spec section 51).

### The Windows case, and why no exception was made

Node refuses to spawn `.cmd` and `.bat` files without a shell. That refusal is
deliberate hardening — those file types re-parse their arguments, which is
exactly the injection vector `shell: false` exists to close.

RoutePilot **does not enable a shell to work around it.** Adapters support a
`commandArgs` prefix instead, and the setup error explains the shim. Convenience
did not win.

### Baseline validation runs your commands a second time

To tell a failure the model caused from one it inherited, RoutePilot validates
the workspace **before** the agent runs as well as after — the same commands,
derived from the same manifests. So with `routing.baseline` at its default
`"observe"`, `npm test` runs twice per task rather than once.

Those commands are the repository's own, and **RoutePilot does not establish that
they are free of side effects.** A test suite that writes to a database, pushes a
snapshot, calls a network service or mutates a fixture will do so on the baseline
pass as well. That is not a new capability — the post-run pass has always run
them, and a coding agent given write access to a workspace is already trusted far
further than this. It is a doubling of something that already happened, and it is
written down here rather than left for someone to discover.

If that matters for your workspace, `"routing": { "baseline": "skip" }` runs
nothing beforehand. The honest consequence is that no failure can then be
attributed to the model, so none can be learned from or escalated on. See
[CONFIGURATION.md](CONFIGURATION.md).

### The one exception: `routing.acceptance`

Acceptance criteria are the exception, and they are deliberate rather than an
oversight in the rule above.

An acceptance criterion is whatever proves _this particular task_ was done, and
in practice that is a pipeline — `curl -s localhost:3000/health | grep -q ok`,
or `pytest -k billing && ./scripts/smoke.sh`. An argument array cannot express
those. A check nobody can write is a check nobody runs, and that gap is why
`taskCriteriaMet` stayed permanently null for six phases.

So each configured string is passed to `/bin/sh -c`, or on Windows to
`cmd.exe /d /s /c` with the runtime's re-quoting suppressed. **Shell
metacharacters in these strings are interpreted, not escaped.** That is the
feature, not a defect in it.

**The trust boundary this sits inside.** These strings come from
`routing.acceptance` in a configuration file, and configuration is discovered
from the workspace being worked on — the directory `--root` names, or the
working directory when it does not: `routepilot.config.json`, `.routepilot.json`
or `config/routepilot.json`. A repository can therefore ship one, and pointing
RoutePilot at that repository runs its commands.

Until 2026-09-18 discovery ignored `--root` and always read the working
directory, so a run took its models, prices and acceptance criteria from one
place while validating another. That was not a narrower boundary — it was a
confusing one, and it silently substituted the bundled example config for the
workspace's own.

This does not widen the boundary RoutePilot already operates on: validation
commands come from the workspace's own manifests, so `npm run test`, `go test`,
`cargo test` or `pytest` in a cloned repository already executes whatever that
repository says. That includes its own virtual environment: a `.venv` in the
workspace supplies the Python that runs its tests. A plan runs none of them. Someone
who points a coding agent at a repository has already decided to trust it. But a
hostile repository does gain one more way to run code, and that is worth knowing
before you run RoutePilot somewhere you would not run `npm test`.

**What it is not.** No model output, adapter response, or prompt reaches a
shell. Those are untrusted by construction and nothing in this path takes input
from them. The exception is exactly one function, `acceptanceCommands`, and
`src/infra/command-safety.test.ts` fails the build if a second caller appears.

That guard exists because of how the first version worked: `NodeCommandRunner`
suppressed quoting whenever a request's arguments happened to begin
`cmd.exe /d /s /c`, so a security property of the command port depended on an
unrelated module's argument formatting, and any future caller matching that
shape would have inherited it silently. The permission is now stated on the
request by the caller that knows why it is safe.

---

## Observing what changed

Before and after each attempt RoutePilot runs `git status --porcelain
--untracked-files=all -- .` in the workspace, as argv and never through a shell,
and compares the two listings. Nothing is read, written or committed; the only
information taken is which paths differ. The `-- .` keeps it to the workspace: a
workspace inside a larger repository, such as a monorepo package or a home
directory that is itself a repository, does not have the rest of it scanned.

It is there because an agent's own list of changed files comes from its tool
events, and an edit made through a shell command appears in none of them — so a
run that rewrote a file could be recorded as having changed nothing, and skip
the validation that decision controls.

A workspace that is not a git repository yields **unknown**, not "nothing
changed", and the run falls back to what the agent reported.

## Undoing a run

`routepilot run --execute` records what the run changed so `routepilot undo`
can put it back. Before the agent starts, the content of every file that
already differs from HEAD is saved with `git hash-object -w`; afterwards the
same is done for everything that differs now, or that a commit made during the
run touched. Those are loose objects in the repository's own object store, and
the list of runs (the last 20) is kept in `.git/routepilot/runs.jsonl`. Nothing
is committed, staged, reset or checked out, and no ref is created.

Undo writes only the files the run changed, and only while each still holds
exactly what the run left. If any was edited since, nothing is written unless
`--force` is given, and then what is there is saved first and the command to
recover it is printed. A path in the record that resolves outside the
repository is refused. Ignored files are never looked at, and neither is the
telemetry store when it is kept inside the repository. A commit the agent made
is reported, with the `git reset --soft` that would drop it, but not undone.

---

## What a failing check sends to the model

When a check fails, its output goes into the prompt of the next attempt, up to
6,000 characters. If the task moves to a model from another
provider, that provider sees them. Text shaped like a credential is removed
first, but a check that prints private data in another form will pass it on. The
output is quoted as program output rather than instructions; it is still text the
repository controls, as is every file the agent reads. It is not stored.

## Stopping a run

Ctrl-C during `run --execute` stops the agent and everything it started, the same
way a timeout does (below), and starts nothing further: no retry, no escalation,
no check. The run then finishes as `cancelled`, with exit code 130. What it
changed is recorded, so `routepilot undo` can put it back, and its cost is
settled; an agent stopped before it reported its usage is counted at the
estimate, because the provider has probably billed for it. Nothing is held
against the model. A terminal being closed, `kill` and Ctrl-Break are treated
the same way.

A second Ctrl-C quits at once, without waiting or recording. `kill -9` and the
Windows Task Manager cannot be caught, and end RoutePilot where it stands.

## Command timeouts

Every spawned process has a timeout. A validation command that hangs is
abandoned and reported as _not run_ — which is different from _failed_, and the
distinction is preserved all the way into the outcome score, because a check
that could not run must not count against a model. A command that starts and is
then killed without an exit code is treated the same way.

A command that runs past its timeout is stopped along with everything it
started. Killing only the process RoutePilot spawned leaves its children
running: that is how a timed-out `git status` used to keep scanning after
RoutePilot had given up on it, because Git for Windows' `git.exe` is a launcher
for the real one, and `npm` and test runners start trees of their own.

- **Windows:** `taskkill /T /F` on the command.
- **Linux and macOS:** the command is paused with SIGSTOP so it cannot start
  anything more; everything under it is found from the process table (`ps`, or
  `/proc` on a Linux without it); all of it is sent SIGTERM and resumed, so a
  process that handles the signal can clean up; and whatever is still running
  two seconds later is sent SIGKILL. The command is deliberately not given a
  process group of its own: Ctrl-C in a terminal reaches only the foreground
  group, and a command outside it would outlive RoutePilot.

A process that has already left the tree cannot be found this way: one that
made itself a daemon, or whose parent exited before the timeout and left it to
the system.

The first paragraph described an intention rather than the behaviour until
2026-09-18: `ValidationEngine` reported a timeout as a failing check, so a
hanging acceptance command could be classified as model weakness, buy an
escalation and train the router. The promise and the code now agree, and
`src/core/run/timeout-is-not-a-verdict.test.ts` fails if they part again.

---

## Credentials

RoutePilot **never holds a credential.** A provider names an environment
variable:

```jsonc
{ "auth": { "kind": "apiKey", "envVar": "ANTHROPIC_API_KEY" } }
```

- The value is never read into a configuration object.
- It is never written to telemetry — there is no field for it.
- `routepilot status` reports whether the variable is _set_, never its value.
- Adapter credentials belong to the adapter's own tool. RoutePilot does not read
  Claude Code's or Cursor's authentication.

Anything that could carry a secret into a log or the UI passes through
`redact()` first. See [PRIVACY.md](PRIVACY.md).

---

## Network

RoutePilot makes **no network call of its own**. There is no telemetry endpoint,
no update check, no license server.

The only outbound traffic is a coding agent talking to the provider you
configured — traffic that would have happened anyway.

Any local server binds to **localhost** by default and is never exposed publicly
without explicit configuration.

---

## Filesystem

- Repository analysis is **read-only**. The `FileSystemPort` the analyzer
  depends on has no write method, so it cannot modify a workspace even by
  mistake.
- Absolute paths are stripped before storage.
- RoutePilot **never commits your code** (architectural principle 13).

---

## Untrusted workspace settings

A `.vscode/settings.json` arrives with a repository — through a clone, a branch,
or a pull request from a stranger — and VS Code applies it without ceremony.

So editor settings may make RoutePilot **more** careful and never less:

| setting                                | allowed direction                        |
| -------------------------------------- | ---------------------------------------- |
| `routepilot.requestBudget`             | may lower the budget, never raise it     |
| `routepilot.minimumSuccessProbability` | may raise the threshold, never lower it  |
| `routepilot.exploration.enabled`       | may switch exploration **off**, never on |
| `routepilot.operationMode`             | may become stricter, never laxer         |

Without that asymmetry, opening an untrusted repository would be enough to turn
on experiments and remove a spending cap. Refusals are reported to the user
rather than silently dropped.

---

## Spending

Money is a security concern here, because the failure mode is unbounded cost.

- The request budget is **enforced**. RoutePilot never silently exceeds it: it
  asks, stops, or falls back, and says which (principle 7).
- Escalation is bounded by `maxEscalationsPerTask` and `maxRetriesPerModel`.
  A run that exhausts them stops with a reason rather than climbing forever.
- Exploration is capped by `maxCostPremium` — the price of information, bounded.
- `--mode` defaults to **production**, which forbids exploration. Forgetting the
  flag can only suppress an experiment, never authorise one. A typo is a hard
  error.
- Session, daily and monthly budgets are **enforced** by `run --execute`, across
  every run that shares a telemetry store. A run claims its projected cost under
  a database lock before the agent starts, so parallel runs cannot spend the same
  headroom and an interrupted run still counts. `routepilot spend` shows the
  totals.

---

## Destructive and production work

Exploration — deliberately trying a model RoutePilot does not believe is best —
is refused outright on any task carrying a hazard: `destructive`, `production`,
`security`, `credentials`, `payments`, `data-migration`.

The refusal matches on the **hazard**, not on the risk score. A destructive task
that happens to score low is still destructive, and a threshold on the number
alone would wave it through.

---

## Supply chain

One runtime dependency: `zod`. The SQLite driver is Node's own `node:sqlite`,
chosen partly so there is no native module in the tree.

---

## Reporting a problem

This is an unreleased, unlicensed project with no security contact. If you are
evaluating it, treat the limitations below as the current state rather than as
oversights awaiting a patch.

---

## Limitations

1. **No budget can stop an agent that is already running.** Limits decide what
   is started. An attempt that costs more than projected can pass one, and the
   run says so. Session, daily and monthly budgets also need the telemetry store:
   without it they are not enforced, and only `"onExceeded": "stop"` refuses to
   run.
2. **Redaction is pattern-based.** It catches the credential shapes it knows;
   an unusual format could survive. The real defence is having nowhere to store
   one.
3. **No dependency pinning policy** beyond a lockfile; direct dependencies are
   declared as ranges. `npm run gate` does run `npm audit --audit-level=low`.
4. **RoutePilot trusts its configuration file.** A malicious `routepilot.config.json`
   could point at a hostile endpoint. It is treated as trusted input, like any
   other config file in a repository you have chosen to open.
5. **Baseline validation is not established to be side-effect free.** It runs the
   workspace's own build and test commands an extra time per task, and whatever
   those commands do, they do twice. See above. Files they create count as the
   run's: `cargo` writes a missing `Cargo.lock`, for one, and undo removes it.
6. **Undo cannot restore everything.** Files over 20 MB, symlinks and anything
   other than a plain file are listed as not restored. Saved content is
   unreferenced, so `git gc` may remove it after about two weeks; undo then
   stops before writing anything. Changes made outside the workspace, or to
   ignored files, are not recorded at all. A restored file is written as git
   would check it out, so its line endings follow your git settings rather than
   whatever the file had before.

Two entries were removed once the evidence contradicted them: both agent
adapters have been verified against their real tools, and the VS Code extension
has been run in real VS Code. See
[`src/adapters/verification.ts`](../src/adapters/verification.ts) and
[EXTENSION.md](EXTENSION.md) for the dated records.
