/**
 * Documentation guards.
 *
 * Documentation rots more quietly than code: a broken link or a stale claim
 * fails nothing, so nobody notices until a reader is misled. These are the
 * claims worth failing a build over.
 *
 * Deliberately **not** here: prose style, heading structure, spelling. Those are
 * matters of judgement and a test that enforced them would be a nuisance rather
 * than a guard.
 */

import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ADAPTER_VERIFICATION } from './adapters/verification.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Every markdown file **the project publishes**.
 *
 * Tracked files only. A working tree also holds notes that are deliberately not
 * part of the repository -- an implementation plan, a development log, evidence
 * written by an external reviewer -- and those legitimately link to absolute
 * paths on one machine. Failing the build over a link in a file nobody will ever
 * receive is a guard misfiring, and the temptation is then to weaken the guard
 * itself. Asking git which files are real keeps it strict about what matters.
 */
async function markdownFiles(): Promise<string[]> {
  const tracked = spawnSync('git', ['ls-files', '*.md', '**/*.md'], {
    cwd: root,
    encoding: 'utf8',
  });

  if (tracked.status === 0) {
    return tracked.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line) => join(root, line));
  }

  // No git, or not a repository: fall back to walking, so this still runs from
  // an extracted archive.
  return walkForMarkdown(root);
}

async function walkForMarkdown(dir: string): Promise<string[]> {
  const skip = new Set(['node_modules', 'dist', 'coverage', '.git', 'out']);
  const entries = await readdir(dir, { withFileTypes: true });
  const found: string[] = [];

  for (const entry of entries) {
    if (skip.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walkForMarkdown(path)));
    else if (entry.name.endsWith('.md')) found.push(path);
  }

  return found;
}

const REQUIRED_DOCS = [
  'README.md',
  'docs/ARCHITECTURE.md',
  'docs/ROADMAP.md',
  'docs/CONFIGURATION.md',
  'docs/RUN_LOOP.md',
  'docs/INTEGRATIONS.md',
  'docs/CLAUDE_CODE.md',
  'docs/CURSOR.md',
  'docs/ESCALATION.md',
  'docs/LEARNING.md',
  'docs/EVALUATION.md',
  'docs/PRIVACY.md',
  'docs/SECURITY.md',
  'docs/DEVELOPMENT.md',
];

describe('every documented file exists', () => {
  it.each(REQUIRED_DOCS)('%s', async (relativePath) => {
    const contents = await readFile(join(root, relativePath), 'utf8');
    expect(contents.length).toBeGreaterThan(200);
  });
});

describe('internal links resolve', () => {
  it('every relative markdown link points at a file that exists', async () => {
    // A broken link is the most common way documentation lies, and the easiest
    // to check.
    const files = await markdownFiles();
    expect(files.length).toBeGreaterThan(10);

    const pattern = /\[[^\]]+\]\(([^)#]+?)(?:#[^)]*)?\)/g;
    const broken: string[] = [];

    for (const file of files) {
      const contents = await readFile(file, 'utf8');
      for (const match of contents.matchAll(pattern)) {
        const href = match[1]?.trim();
        if (href === undefined) continue;
        if (/^(https?:|mailto:)/.test(href)) continue;

        const target = normalize(resolve(dirname(file), href));
        const exists = await readFile(target).then(
          () => true,
          () => false,
        );
        if (!exists) broken.push(`${relative(root, file)} -> ${href}`);
      }
    }

    expect(broken).toEqual([]);
  });
});

describe('the documentation does not overclaim', () => {
  it('the README agrees with the table about what is unverified', async () => {
    // This guard has tracked three states. It first asserted the README said no
    // adapter was verified; then, from 2026-09-03, that it named the ones still
    // outstanding without rounding "one of three" up to "all". On 2026-09-06 the
    // last one was verified, and the guard's old floor -- at least one adapter
    // must be unverified -- became a demand that the project never finish.
    //
    // The invariant underneath was never that count. It is that the README and
    // the table say the same thing, which has to hold in both directions: name
    // every unverified adapter while any remain, and stop calling them
    // unverified once none do.
    const unverified = ADAPTER_VERIFICATION.filter(
      (entry) => entry.adapterId !== 'fake' && entry.status !== 'verified',
    );

    const readme = await readFile(join(root, 'README.md'), 'utf8');

    if (unverified.length > 0) {
      for (const entry of unverified) {
        expect(readme.toLowerCase()).toContain(entry.adapterId.split('-')[0]);
      }
      expect(readme).toMatch(/unverified/i);
    } else {
      // Nothing is outstanding, so the README must not imply something is.
      expect(
        /\b(remains?|still)\s+unverified\b/i.test(readme),
        'every adapter is verified, but the README still calls one unverified',
      ).toBe(false);
    }
  });

  it('records how the VS Code extension was verified, and against which version', async () => {
    // This guard used to assert the opposite -- that the docs still said the
    // extension had never been run in VS Code. Phase 26 ran it in a real host,
    // so the guard now holds the replacement claim to the same standard: a
    // version and a way to reproduce it, not an adjective.
    const extension = await readFile(join(root, 'docs', 'EXTENSION.md'), 'utf8');
    // `[\s>]` rather than `\s`: the claim wraps across a markdown
    // blockquote, so a `>` sits between the words.
    expect(extension).toMatch(/real VS Code extension[\s>]+host/i);
    expect(extension).toMatch(/VS Code 1\.\d+/);
    expect(extension).toContain('npm run verify:vscode');
  });

  it('records how the verified adapter was verified, with a date and a version', async () => {
    // Evidence, not an adjective -- the same standard the extension claim is
    // held to. `adapters.test.ts` already requires the evidence object; this
    // requires the README to say what it was.
    const readme = await readFile(join(root, 'README.md'), 'utf8');
    expect(readme).toMatch(/2\.1\.72|Claude Haiku 4\.5/);
    expect(readme).toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('says when a budget does not bind, wherever budgets are described', async () => {
    // A reader who configures a monthly budget and believes it binds is worse
    // off than one who was never offered the setting. The limits are enforced
    // now, but only where spending is recorded, and never on an agent that is
    // already running.
    for (const doc of ['docs/CONFIGURATION.md', 'docs/SECURITY.md', 'README.md']) {
      const contents = (await readFile(join(root, doc), 'utf8')).replace(/\s+/g, ' ');
      expect(contents, doc).toMatch(
        /telemetry( store)?( is)? off|without it they are not enforced/i,
      );
      expect(contents, doc).toMatch(/already running|cannot be stopped/);
    }
  });

  it('gives every document a limitations section', async () => {
    // The project rule: a limitation that is written down is a known
    // constraint; one that is not is a future bug.
    for (const doc of REQUIRED_DOCS) {
      if (doc === 'docs/ROADMAP.md') continue; // a status table, not a guide
      const contents = await readFile(join(root, doc), 'utf8');
      expect(contents.toLowerCase()).toMatch(/limitation|not (yet )?(built|done|implemented)/);
    }
  });
});

describe('phase 24 behaviour is documented where it changed', () => {
  it('ESCALATION.md states that escalation never lowers the bar', async () => {
    const contents = await readFile(join(root, 'docs', 'ESCALATION.md'), 'utf8');
    expect(contents).toMatch(/never lowers?\s+the bar/i);
    expect(contents).toContain('maxTotalCost');
  });

  it('CONFIGURATION.md documents the execution-time limits and the override flag', async () => {
    const contents = await readFile(join(root, 'docs', 'CONFIGURATION.md'), 'utf8');
    expect(contents).toContain('maxExecutionTimeMs');
    expect(contents).toContain('--allow-over-budget');
    // A reader who configures `ask` must not expect an interactive prompt.
    expect(contents).toMatch(/no interactive prompt/i);
  });
});

describe('the adapter docs and the verification table cannot drift apart', () => {
  // They did. v0.3.0 flipped `claude-code` to `verified` and left
  // `docs/CLAUDE_CODE.md` saying "Execution has never been run" -- the code and
  // the page a user actually reads disagreeing about the one claim this project
  // is most careful about. Nothing caught it, because every guard here checked
  // wording rather than agreement.
  const PAGES: Readonly<Record<string, string>> = {
    'claude-code': 'docs/CLAUDE_CODE.md',
    'cursor-cli': 'docs/CURSOR.md',
    'direct-provider': 'docs/DIRECT_PROVIDER.md',
  };

  it('every non-fake adapter has a page held to this rule', () => {
    // Otherwise a new adapter could ship with no page and no guard, which is
    // how `docs/CLAUDE_CODE.md` drifted in the first place.
    const documented = new Set(Object.keys(PAGES));
    for (const entry of ADAPTER_VERIFICATION) {
      if (entry.adapterId === 'fake') continue;
      expect(documented.has(entry.adapterId), `${entry.adapterId} has no documented page`).toBe(
        true,
      );
    }
  });

  it.each(Object.entries(PAGES))('%s agrees with its page', async (adapterId, page) => {
    const entry = ADAPTER_VERIFICATION.find((candidate) => candidate.adapterId === adapterId);
    expect(entry, `no verification entry for ${adapterId}`).toBeDefined();

    const contents = (await readFile(join(root, page), 'utf8')).toLowerCase();
    const claimsUnrun = /execution has never been run|status:\s*\*\*unverified/.test(contents);

    if (entry?.status === 'verified') {
      expect(claimsUnrun, `${page} still says execution has never been run`).toBe(false);
      // A verified adapter must show the version it was verified against, so
      // the claim stays checkable rather than becoming an adjective.
      expect(
        entry?.evidence?.toolVersion,
        'a verified adapter must record a version',
      ).toBeDefined();
      expect(contents).toContain((entry?.evidence?.toolVersion ?? '').toLowerCase());
    } else {
      expect(claimsUnrun, `${page} should say execution is unverified`).toBe(true);
    }
  });

  it('the README capability table agrees with the verification record', async () => {
    // It did not. The table called the direct HTTP adapter "implemented,
    // unverified" while the README's own status section, and
    // ADAPTER_VERIFICATION, both said verified on 2026-09-06. The guard above
    // checks each adapter's own page and never looked at this table, so the
    // README contradicted itself in two places a reader compares directly.
    const readme = await readFile(join(root, 'README.md'), 'utf8');
    const rows = readme
      .split('\n')
      .filter((line) => /^\|\s*Agent adapters:/.test(line))
      .map((line) => line.toLowerCase());

    expect(rows.length).toBeGreaterThan(0);

    for (const entry of ADAPTER_VERIFICATION) {
      if (entry.adapterId === 'fake') continue;
      const name = entry.adapterId.split('-')[0] ?? '';
      const row = rows.find((line) => line.includes(name));
      if (row === undefined) continue; // adapters may share a row

      if (entry.status === 'verified') {
        expect(row, `the README table still calls ${entry.adapterId} unverified`).not.toMatch(
          /\bunverified\b/,
        );
      } else {
        expect(row, `the README table claims ${entry.adapterId} is verified`).not.toMatch(
          /\*\*verified/,
        );
      }
    }
  });

  it('records which permission mode was verified for Claude Code', async () => {
    // This guard has tracked three states. It first asserted a *prediction* --
    // print mode cannot prompt, so a write may fail. On 2026-09-04 the fixture
    // tasks made it an observation. Later the same day `acceptEdits` was run and
    // scored 4/4, so the page must no longer call the remedy untested; it must
    // name the mode, and must not present `bypassPermissions` as the answer.
    const contents = await readFile(join(root, 'docs', 'CLAUDE_CODE.md'), 'utf8');
    expect(contents).toMatch(/permission-mode/);
    expect(contents).toContain('acceptEdits');
    expect(contents).toContain('bypassPermissions');
    expect(contents).toMatch(/verified on 2026-09-04/i);
    expect(contents).not.toMatch(/whether that fixes it is untested/i);
  });

  it('does not claim Claude Code cannot be verified from an agent session', async () => {
    // It can: clearing CLAUDECODE and CLAUDE_CODE_ENTRYPOINT lifts the nesting
    // refusal, which is how the 4/4 run was obtained. The old wording said a
    // human at a plain terminal was required, and that was simply wrong.
    for (const page of ['docs/CLAUDE_CODE.md', 'src/adapters/verification.ts']) {
      const contents = await readFile(join(root, page), 'utf8');
      expect(contents, `${page} still claims nesting cannot be worked around`).not.toMatch(
        /impossible to verify from inside an agent session/i,
      );
    }
  });
});
