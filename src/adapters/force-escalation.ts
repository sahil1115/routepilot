import type { AgentEvent } from '../core/types/agent.js';
import type { ExecutorPort } from '../core/types/run.js';

export const FORCED_FAILURES = ['model-weakness', 'provider-failure', 'tool-failure'] as const;
export type ForcedFailure = (typeof FORCED_FAILURES)[number];

/** A one-shot dev harness: the first attempt costs nothing and calls no adapter. */
export function forceEscalation(executor: ExecutorPort, failure: ForcedFailure): ExecutorPort {
  let injected = false;
  return {
    execute(request, model, signal) {
      if (injected) return executor.execute(request, model, signal);
      injected = true;
      // The classifier requires observed evidence for model weakness, so send
      // actual normalized failure signals rather than bypassing classification.
      const events: AgentEvent[] = [];
      const count = failure === 'model-weakness' ? 3 : failure === 'tool-failure' ? 1 : 0;
      for (let i = 0; i < count; i += 1) {
        events.push(
          { kind: 'tool-call', timestamp: 0, tool: 'synthetic' },
          { kind: 'tool-result', timestamp: 0, tool: 'synthetic', ok: false },
        );
      }
      const failureType = {
        'model-weakness': 'MODEL_WEAKNESS',
        'provider-failure': 'PROVIDER_FAILURE',
        'tool-failure': 'TOOL_FAILURE',
      } as const;
      return Promise.resolve({
        result: {
          status: 'failed',
          changedFiles: [],
          failureType: failureType[failure],
          errorSummary: `Synthetic ${failure} injected by --force-escalation`,
          usage: { inputTokens: 0, outputTokens: 0 },
        },
        adapterId: 'force-escalation',
        adapterAttempts: 0,
        events,
      });
    },
  };
}
