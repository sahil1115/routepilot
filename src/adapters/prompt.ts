/**
 * The text an agent is actually given.
 *
 * `TaskRunner` builds a briefing for each attempt after the first — what was
 * tried, which files were touched, which checks are failing — and puts it on
 * the execution request as `priorAttemptSummary`. For four releases no adapter
 * read it. Every adapter sent `request.prompt` and nothing else, so an
 * escalated model received the original task and a workspace someone else had
 * already edited, with no account of what had happened to it. The run loop
 * documentation claimed the handoff was proven by a real escalation; it was
 * not, because it was never delivered.
 *
 * One function, so that "the prompt an adapter sends" has a single definition
 * and a guard test can insist every adapter uses it.
 */

import type { AgentExecutionRequest } from '../core/types/agent.js';
import { redactSecrets } from '../telemetry/redaction.js';

/**
 * Where the briefing begins.
 *
 * A visible boundary matters: everything above it is the user's task, and
 * everything below it is RoutePilot describing what already happened. Without
 * that, an agent cannot tell which instructions are the user's.
 */
const HANDOFF_HEADING = '--- RoutePilot: earlier attempts on this task ---';

/**
 * The full prompt for one execution: the task, and the handoff when there is
 * one.
 *
 * The task comes first. It is what the user asked for, and burying it under a
 * page of context invites an agent to treat the context as the instruction.
 */
export function composePrompt(request: AgentExecutionRequest): string {
  const summary = request.priorAttemptSummary;
  if (summary === undefined || summary.trim() === '') return request.prompt;

  return [
    request.prompt,
    '',
    HANDOFF_HEADING,
    'An earlier attempt at this task did not finish it. The workspace already',
    'contains its changes. This is a summary, not a transcript.',
    '',
    // It quotes what the project's own checks printed, and a check can print
    // anything, its environment included. The prompt is also a command-line
    // argument, which other programs on the machine can read.
    redactSecrets(summary.trim()),
  ].join('\n');
}
