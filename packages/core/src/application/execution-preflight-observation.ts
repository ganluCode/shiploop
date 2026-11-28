import { projectRunObservation } from './run-observation.js';
import type { ExecutionPreflight } from '../ports/execution-preflight.js';
import type { RunObservationEvent } from '../ports/run-observation.js';

/** Observe only the completed check. This wrapper cannot create or infer a Run. */
export function observeExecutionPreflight(preflight: ExecutionPreflight, options: {
  hostInstanceId: string;
  now?: () => number;
  emit: (event: RunObservationEvent) => void | Promise<void>;
}): ExecutionPreflight {
  const now = options.now ?? Date.now;
  let sequence = 0;
  return async (projectId, featureIds, context) => {
    // The clock and the observer are auxiliary, including when supplied by callers.
    let started: number | undefined;
    try { started = now(); } catch { /* observation unavailable */ }
    let issues: Awaited<ReturnType<ExecutionPreflight>> | undefined;
    let failed = false;
    try {
      issues = await preflight(projectId, featureIds, context);
      return issues;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        const ended = now();
        for (const featureId of new Set(featureIds)) {
          const issue = issues?.find(item => item.featureId === featureId);
          const action = issue?.stage === 'approval' ? 'review_approval'
            : issue?.reason.includes('budget') ? 'review_budget' : 'review_configuration';
          const input = { schemaVersion: 1, node: 'execution.preflight.completed',
            occurredAt: new Date(ended).toISOString(), source: { kind: 'host_hook', hostInstanceId: options.hostInstanceId, sequence: ++sequence },
            projectId, featureId, ...(context?.runId && new Set(featureIds).size === 1 ? { runId: context.runId } : {}), status: failed || issue ? 'failed' : 'succeeded',
            ...(started !== undefined && Number.isSafeInteger(ended - started) && ended >= started ? { durationMs: ended - started } : {}),
            ...(failed ? { errorCode: 'preflight_exception', nextAction: 'inspect_failure' }
              : issue ? { errorCode: issue.reason, nextAction: action } : { nextAction: 'wait' }),
          };
          let result = projectRunObservation(input);
          if (!result.ok && issue) result = projectRunObservation({ ...input, errorCode: 'preflight_failed' });
          if (result.ok) {
            try { void Promise.resolve(options.emit(result.event)).catch(() => {}); } catch { /* output is best effort */ }
          }
        }
      } catch { /* never change the preflight result or original exception */ }
    }
  };
}
