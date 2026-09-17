/**
 * Cursor event normalisation, where silence is not failure.
 *
 * A terminal-command event carries `exit_code` when the CLI knows one. The
 * first version read a missing code as `asNumber(undefined) !== 0` and so
 * reported `ok: false` — a failed command, from an event that never said the
 * command failed. The execution monitor counts failed tool calls as struggle,
 * and struggle is part of what buys an escalation, so an under-specified event
 * could spend money.
 */

import { describe, expect, it } from 'vitest';

import { normalizeCursorEvent } from './events.js';

const NOW = 1_700_000_000_000;

describe('a terminal command with no exit code has not reported a verdict', () => {
  it('omits ok entirely when nothing says how it went', () => {
    const event = normalizeCursorEvent({ type: 'terminal' }, NOW);

    expect(event?.kind).toBe('terminal-command');
    // Not false, and not true. The field is absent, which is how the rest of
    // the pipeline recognises "unknown".
    expect(event && 'ok' in event).toBe(false);
  });

  it('reports success on exit code zero', () => {
    expect(normalizeCursorEvent({ type: 'terminal', exit_code: 0 }, NOW)?.ok).toBe(true);
  });

  it('reports failure on a non-zero exit code', () => {
    expect(normalizeCursorEvent({ type: 'terminal', exit_code: 1 }, NOW)?.ok).toBe(false);
  });

  it('believes an explicit error flag even without an exit code', () => {
    expect(normalizeCursorEvent({ type: 'shell', is_error: true }, NOW)?.ok).toBe(false);
  });

  it('carries no command text, which may hold secrets', () => {
    const event = normalizeCursorEvent(
      { type: 'terminal', exit_code: 0, command: 'deploy --token=sk-secret' },
      NOW,
    );

    expect(JSON.stringify(event)).not.toContain('sk-secret');
  });
});
