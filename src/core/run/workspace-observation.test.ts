/**
 * What the agent changed, observed rather than taken on trust.
 *
 * `AgentResult.changedFiles` is assembled from an agent's own tool events. The
 * Claude Code adapter says plainly that this is a lower bound -- `Bash` can
 * write anything and reports no path -- and then the runner used the count to
 * decide whether to validate at all. So an agent that rewrote a file with a
 * shell command could be recorded as having changed nothing, and skip the
 * checks that would have caught it. The lower bound was documented and then
 * consumed as though it were exact.
 *
 * Unknown is kept distinct from empty throughout: a workspace that cannot be
 * observed resolves towards validating, never away from it.
 */

import { describe, expect, it } from 'vitest';

import { ValidationEngine, type CheckCommand } from '../execution/validation.js';
import { ModelRegistry } from '../registry/model-registry.js';
import { RoutingEngine } from '../routing/routing-engine.js';
import type { WorkspaceObserverPort, WorkspaceSnapshot } from '../ports.js';
import {
  ScriptedCommandRunner,
  ScriptedExecutor,
  steppingClock,
} from '../../test-support/e2e-fixtures.js';
import { cheapModel, featuresFor, policy } from '../../test-support/routing-fixtures.js';
import { TaskRunner } from './task-runner.js';

const TASK = 'Explain how session handling works.';
const TESTS: CheckCommand = { command: 'npm', args: ['run', 'test'] };

/** An observer that reports a fixed set of changes, or cannot answer at all. */
function observer(changed: readonly string[] | null): WorkspaceObserverPort {
  return {
    snapshot: () => Promise.resolve(changed === null ? null : { entries: new Map() }),
    changedSince: (_root: string, _snapshot: WorkspaceSnapshot) => Promise.resolve(changed),
  };
}

/** A run whose agent reports no changed files at all. */
async function run(options: { workspace?: WorkspaceObserverPort | undefined }) {
  const models = new ModelRegistry([cheapModel()]);
  const commands = new ScriptedCommandRunner();

  const result = await new TaskRunner({
    models,
    router: new RoutingEngine(models),
    // Completes, and names no changed file -- exactly what an adapter reports
    // when the agent worked through a shell.
    executor: new ScriptedExecutor({}, { result: { status: 'completed', changedFiles: [] } }),
    clock: steppingClock(),
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    validation: new ValidationEngine({ runner: commands, commands: { tests: TESTS } }),
  }).run({
    requestId: 'workspace',
    task: TASK,
    workspaceRoot: '/workspace',
    features: featuresFor(TASK),
    policy: policy({ minimumSuccessProbability: 0.5 }),
  });

  return { result, commands };
}

/** Validation commands run after the baseline observation. */
function postRunChecks(commands: ScriptedCommandRunner): number {
  return commands.requests.length;
}

describe('a shell edit is not an absence of edits', () => {
  it('validates a run the agent reported as changing nothing', async () => {
    // The defect, at the level a user would feel it: files changed, no tool
    // event named them, and nothing checked the result.
    const withoutObserver = await run({});
    const withObserver = await run({ workspace: observer(['src/session.ts']) });

    expect(postRunChecks(withObserver.commands)).toBeGreaterThan(
      postRunChecks(withoutObserver.commands),
    );
  });

  it('names the observed file alongside whatever the agent reported', async () => {
    const { result } = await run({ workspace: observer(['src/session.ts']) });

    expect(result.attempts[0]?.changedFiles).toContain('src/session.ts');
  });

  it('believes an observation that nothing changed', async () => {
    // The other direction. An explanation task that really did change nothing
    // must not pay for a full validation pass, or the observation would only
    // ever add cost.
    const observed = await run({ workspace: observer([]) });
    const unobserved = await run({});

    expect(postRunChecks(observed.commands)).toBe(postRunChecks(unobserved.commands));
  });

  it('falls back to the agent’s account when the workspace cannot be observed', async () => {
    // Not a git repository. `null` is unknown, and unknown must not read as
    // "nothing changed" -- the runner uses what the agent reported instead.
    const { result } = await run({ workspace: observer(null) });

    expect(result.attempts[0]?.changedFiles).toEqual([]);
  });
});
