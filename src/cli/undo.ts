/**
 * `routepilot undo`: put back what a run changed.
 *
 * Only files the run itself changed, and only while they still hold exactly
 * what the run left: the user's own uncommitted work, before the run or since,
 * is never touched. Nothing is committed, staged, reset or checked out
 * (principle 13); see `src/infra/run-snapshot.ts`.
 */

import {
  applyUndo,
  listRuns,
  planUndo,
  type RunRecord,
  type UndoPlan,
  type UndoResult,
} from '../infra/run-snapshot.js';
import { plural, renderTable } from './format.js';

/** Recent runs in a repository, for `undo --list`. */
export async function renderRunList(workspaceRoot: string): Promise<string> {
  const runs = await listRuns(workspaceRoot);
  if (runs.length === 0) return 'No run has been recorded in this repository yet.';

  return `Recent runs (newest first)\n${renderTable(
    ['RUN', 'WHEN', 'OUTCOME', 'FILES', 'STATE'],
    runs.map((run) => [
      run.requestId,
      timestamp(run.recordedAt),
      run.outcome,
      String(run.changes.length),
      run.undoneAt === null ? 'can be undone' : `undone ${timestamp(run.undoneAt)}`,
    ]),
  )}\n\n  Undo one with: routepilot undo --run <RUN>`;
}

/** What undo would do, or did. */
export function renderUndo(
  plan: UndoPlan,
  result: UndoResult | null,
  options: { readonly dryRun: boolean },
): string {
  const { record } = plan;
  const pending = plan.files.filter((file) => file.state !== 'already-undone');
  const verb =
    pending.length === 0 ? 'Nothing to undo for' : options.dryRun ? 'Would undo' : 'Undid';
  const lines = [
    `${verb} ${record.requestId} ` +
      `(${record.outcome}, ${record.models.join(' -> ') || 'no model'}, ${timestamp(record.recordedAt)})`,
  ];

  if (pending.length === 0) {
    lines.push('  Every file it changed is already back as it was.');
  } else {
    lines.push(
      renderTable(
        ['FILE', 'ACTION', ''],
        pending.map((file) => [
          file.path,
          file.before === null ? 'remove (the run created it)' : 'restore',
          file.state === 'edited-since'
            ? result === null
              ? 'edited since the run'
              : 'edited since the run; overwritten'
            : '',
        ]),
      ),
    );
  }

  for (const saved of result?.overwritten ?? []) {
    lines.push(
      `  Your later version of ${saved.path} was saved. Recover it with:`,
      `    git cat-file -p ${saved.savedAs} > "${saved.path}"`,
    );
  }

  if (record.unrestorable.length > 0) {
    lines.push(
      `  Not restored, because RoutePilot could not save them (too large, or not a file): ` +
        record.unrestorable.join(', '),
    );
  }

  if (record.headAfter !== null && record.headAfter !== record.headBefore) {
    lines.push(
      '  The run also made a commit. Files are restored, but the commit is still there:',
      `    HEAD moved from ${short(record.headBefore)} to ${short(record.headAfter)}.`,
      ...(record.headBefore === null
        ? []
        : [
            `    To drop it while keeping your files: git reset --soft ${short(record.headBefore)}`,
          ]),
    );
  }

  if (options.dryRun && pending.length > 0) {
    lines.push('', '  Nothing was changed. Run without --dry-run to do it.');
  }
  return lines.join('\n');
}

export { applyUndo, listRuns, planUndo };

/** The undo hint printed after a run. Null when the run changed nothing. */
export function undoHint(record: RunRecord | null): string | null {
  if (record === null) return null;
  const files = record.changes.length;
  const missing = record.unrestorable.length;
  return (
    `routepilot undo puts back the ${plural(files, 'file')} this run changed` +
    (missing === 0 ? '' : ` (${plural(missing, 'other')} cannot be restored)`)
  );
}

function short(head: string | null): string {
  return head === null ? '(no commit)' : head.slice(0, 10);
}

function timestamp(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}
