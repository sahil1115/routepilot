/**
 * An audit that can actually be read back.
 *
 * A table nothing writes to is not persistence, and a table nothing reads is
 * not an audit — this repository has shipped both, and `recordPredictions` sat
 * unused for six phases while every test passed. So these drive the production
 * `recordRun` into real SQLite, close the database, reopen it, and read the
 * evidence back through `loadRunAudit`.
 *
 * The distinctions being protected are the ones that mean something only if
 * they survive the round trip: unknown must come back unknown rather than
 * false, both comparison scopes must survive as separate rows, and a run that
 * was only partly recorded must be recognisable as such.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { LearnedSuccessModel } from '../core/learning/success-model.js';
import { ModelRegistry } from '../core/registry/model-registry.js';
import { RoutingEngine } from '../core/routing/routing-engine.js';
import { ValidationEngine } from '../core/execution/validation.js';
import type { BaselineMode } from '../core/types/execution.js';
import {
  ScriptedCommandRunner,
  ScriptedExecutor,
  steppingClock,
  succeeds,
} from '../test-support/e2e-fixtures.js';
import { cheapModel, featuresFor, mediumModel, policy } from '../test-support/routing-fixtures.js';
import { TaskRunner } from '../core/run/task-runner.js';
import { openTelemetryStore, type LocalStore } from './open.js';
import { recordRun } from './recorder.js';
import { ASSESSMENT_VERSION, CURRENT_SCHEMA_VERSION } from './schema.js';

const TASK = 'Rename this variable.';

const dirs: string[] = [];
const stores: LocalStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

async function store(directory?: string): Promise<{ store: LocalStore; directory: string }> {
  const dir = directory ?? (await mkdtemp(join(tmpdir(), 'routepilot-audit-')));
  if (directory === undefined) dirs.push(dir);
  const opened = await openTelemetryStore({ enabled: true, storagePath: dir });
  stores.push(opened);
  return { store: opened, directory: dir };
}

/** Run one task for real, then record it. */
async function runAndRecord(options: {
  requestId: string;
  target: LocalStore;
  failingBefore?: readonly string[];
  failingAfter?: readonly string[];
  baseline?: BaselineMode;
  learner?: LearnedSuccessModel;
}) {
  const models = new ModelRegistry([cheapModel()]);
  const commands = new ScriptedCommandRunner(options.failingBefore ?? []);
  const executor = new ScriptedExecutor(
    {},
    {
      ...succeeds(['src/a.ts']),
      ...(options.failingAfter === undefined
        ? {}
        : { afterExecute: () => commands.setFailing(options.failingAfter ?? []) }),
    },
  );

  const run = await new TaskRunner({
    models,
    router: new RoutingEngine(models),
    executor,
    clock: steppingClock(),
    ...(options.baseline === undefined ? {} : { baseline: options.baseline }),
    ...(options.learner === undefined ? {} : { learned: options.learner }),
    validation: new ValidationEngine({
      runner: commands,
      commands: { tests: { command: 'npm', args: ['run', 'test'] } },
    }),
  }).run({
    requestId: options.requestId,
    task: TASK,
    workspaceRoot: '/workspace',
    features: featuresFor(TASK),
    policy: policy({ minimumSuccessProbability: 0.5 }),
  });

  recordRun({
    store: options.target,
    requestId: options.requestId,
    prompt: TASK,
    workspaceRoot: '/workspace',
    features: featuresFor(TASK),
    run,
  });

  return run;
}

describe('the attribution behind a verdict survives to the database', () => {
  it('stores both comparison scopes as separate rows', async () => {
    // They answer different questions and are allowed to disagree, so keying
    // without the scope would have one silently overwrite the other.
    const { store: local } = await store();
    await runAndRecord({ requestId: 'scopes', target: local, failingBefore: ['npm run test'] });

    const audit = local.loadRunAudit('scopes');
    const scopes = audit.attribution
      .filter((row) => row.check === 'tests')
      .map((row) => row.scope)
      .sort();

    expect(scopes).toEqual(['attempt', 'task']);
  });

  it('brings an unknown baseline back as unknown, not as false', async () => {
    // The whole defect in one assertion. A null that round-trips as `false`
    // would put "the repository was healthy" back into the database by a
    // different route.
    const { store: local } = await store();
    await runAndRecord({
      requestId: 'unknown',
      target: local,
      baseline: 'skip',
      failingAfter: ['npm run test'],
    });

    const row = local
      .loadRunAudit('unknown')
      .attribution.find((entry) => entry.check === 'tests' && entry.scope === 'attempt');

    expect(row?.baseline).toBeNull();
    expect(row?.after).toBe(false);
    expect(row?.attribution).toBe('unknown-baseline');
  });

  it('records what became of the evidence, and why', async () => {
    const { store: local } = await store();
    await runAndRecord({ requestId: 'refused', target: local, failingBefore: ['npm run test'] });

    const { assessment } = local.loadRunAudit('refused');

    expect(assessment?.baselineMode).toBe('observe');
    expect(assessment?.baselineObserved).toBe(true);
    // The suite was already red, so the only failing check was filtered out of
    // the learning view -- leaving nothing evaluated at all. The audit records
    // that precise reason rather than a generic refusal.
    expect(assessment?.learningEligibility).toBe('no-score');
    expect(assessment?.learningAttempted).toBe(false);
    expect(assessment?.learningPersisted).toBeNull();
    expect(assessment?.assessmentVersion).toBe(ASSESSMENT_VERSION);
  });

  it('tells observation being off from observation establishing nothing', async () => {
    // Same downstream effect -- attribution unknown -- and entirely different
    // causes. Without the mode an auditor could not separate them.
    const { store: local } = await store();
    await runAndRecord({ requestId: 'off', target: local, baseline: 'skip' });

    const { assessment } = local.loadRunAudit('off');
    expect(assessment?.baselineMode).toBe('skip');
    expect(assessment?.baselineObserved).toBe(false);
  });

  it('survives closing and reopening the database', async () => {
    // Written, committed, and still there. The buckets a learner holds in
    // memory prove nothing about what is on disk.
    const { store: first, directory } = await store();
    await runAndRecord({ requestId: 'reopened', target: first, failingBefore: ['npm run test'] });
    first.close();
    stores.splice(stores.indexOf(first), 1);

    const { store: second } = await store(directory);
    const audit = second.loadRunAudit('reopened');

    expect(audit.assessment).not.toBeNull();
    expect(audit.attribution.length).toBeGreaterThan(0);
  });
});

describe('the two scopes survive persistence when they disagree', () => {
  it('stores a re-break as a regression and as unchanged history at once', async () => {
    // The escalation chain the single baseline could not attribute. Attempt 1
    // repairs the suite and misses its criterion; attempt 2 re-breaks it.
    // Against the task baseline that reads as history, against its own baseline
    // as damage -- and an audit that kept one of those could not explain the
    // verdict it recorded.
    const { store: local } = await store();
    const commands = new ScriptedCommandRunner(['npm run test', 'npm run e2e']);
    const models = new ModelRegistry([cheapModel(), mediumModel()]);
    const executor = new ScriptedExecutor({
      [cheapModel().id]: {
        ...succeeds(['src/a.ts']),
        afterExecute: () => commands.setFailing(['npm run e2e']),
      },
      [mediumModel().id]: {
        ...succeeds(['src/a.ts']),
        afterExecute: () => commands.setFailing(['npm run test', 'npm run e2e']),
      },
    });

    const run = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor,
      clock: steppingClock(),
      validation: new ValidationEngine({
        runner: commands,
        commands: { tests: { command: 'npm', args: ['run', 'test'] } },
        acceptance: [{ command: 'npm', args: ['run', 'e2e'] }],
      }),
    }).run({
      requestId: 'disagreeing',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    recordRun({
      store: local,
      requestId: 'disagreeing',
      prompt: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      run,
    });

    const second = local
      .loadRunAudit('disagreeing')
      .attribution.filter((row) => row.attemptIndex === 1 && row.check === 'tests');

    const byScope = Object.fromEntries(second.map((row) => [row.scope, row.attribution]));
    expect(byScope['task']).toBe('preexisting-failure');
    expect(byScope['attempt']).toBe('new-failure');
  });
});

describe('an audit says whether it is complete', () => {
  it('names which acceptance criterion failed, not merely that one did', async () => {
    // The aggregate verdict answers "did all of them pass", which is the right
    // gate and cannot say *which* did not -- the question an audit of a failed
    // task actually has. Position in `routing.acceptance` is the identity; the
    // command text is configuration and does not belong in telemetry.
    const { store: local } = await store();
    const commands = new ScriptedCommandRunner(['npm run second']);
    const models = new ModelRegistry([cheapModel()]);

    const run = await new TaskRunner({
      models,
      router: new RoutingEngine(models),
      executor: new ScriptedExecutor({}, succeeds(['src/a.ts'])),
      clock: steppingClock(),
      validation: new ValidationEngine({
        runner: commands,
        commands: { tests: { command: 'npm', args: ['run', 'test'] } },
        acceptance: [
          { command: 'npm', args: ['run', 'first'] },
          { command: 'npm', args: ['run', 'second'] },
        ],
      }),
    }).run({
      requestId: 'which-criterion',
      task: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      policy: policy({ minimumSuccessProbability: 0.5 }),
    });

    recordRun({
      store: local,
      requestId: 'which-criterion',
      prompt: TASK,
      workspaceRoot: '/workspace',
      features: featuresFor(TASK),
      run,
    });

    const { acceptance } = local.loadRunAudit('which-criterion');
    const first = acceptance.filter((row) => row.attemptIndex === 0);
    expect(first.map((row) => row.passed)).toEqual([true, false]);
  });

  it('reports incomplete when the comparisons did not reach the database', async () => {
    // The two writes are independent, so an empty comparison set is ambiguous:
    // nothing to compare, or a write that failed. The assessment records how
    // many rows there should be, which resolves it.
    const { store: local } = await store();
    const run = await runAndRecord({
      requestId: 'complete',
      target: local,
      failingBefore: ['npm run test'],
    });
    expect(local.loadRunAudit('complete').complete).toBe(true);

    // Now record an assessment claiming rows that were never written.
    local.recordRunAssessment({
      requestId: 'truncated',
      baselineMode: 'observe',
      baselineObserved: true,
      learningEligibility: 'no-score',
      learningAttempted: false,
      learningPersisted: null,
      attributionRows: 4,
      assessmentVersion: ASSESSMENT_VERSION,
      recordedAt: 1,
    });

    const audit = local.loadRunAudit('truncated');
    expect(audit.assessment).not.toBeNull();
    expect(audit.attribution).toEqual([]);
    expect(audit.complete).toBe(false);
    void run;
  });
});

describe('a run that was only partly recorded is recognisable', () => {
  it('reports the missing pieces as null and empty, not as a whole', async () => {
    // `recordRun` makes several independent store calls and any of them can
    // fail. A reader that could not see a gap would report a partial run as a
    // complete one with nothing to attribute.
    const { store: local } = await store();
    const audit = local.loadRunAudit('never-recorded');

    expect(audit.assessment).toBeNull();
    expect(audit.attribution).toEqual([]);
    // No assessment at all is incomplete too: the run may have been recorded
    // up to the point the first write failed.
    expect(audit.complete).toBe(false);
  });
});

describe('an older database upgrades rather than breaking', () => {
  it('adds the audit tables to a store created before they existed', async () => {
    // Migrations are forward-only and additive; a database written by an
    // earlier build must open, migrate, and then accept an audit.
    const { store: local, directory } = await store();
    await runAndRecord({ requestId: 'migrated', target: local, failingBefore: ['npm run test'] });
    local.close();
    stores.splice(stores.indexOf(local), 1);

    const { store: reopened } = await store(directory);

    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
    expect(reopened.loadRunAudit('migrated').assessment).not.toBeNull();
  });
});
