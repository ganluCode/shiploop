import { projectLogFields } from './structured-log.js';
import { runObservationLogFields } from './run-observation.js';
import type { RunObservationEvent } from '../ports/run-observation.js';
import type { LogFields, StructuredLogger } from '../ports/structured-log.js';

export type ProgressSummary = LogFields & { at: number; node: string; detail: string; identity: string; batchId: string; runId: string;
  observation?: RunObservationEvent };

/** Both outputs consume a detached, bounded summary; failures remain observational. */
export function createProgressEmitter(options: { logger?: StructuredLogger; append?: (batchId: string, line: string) => void;
  textEnabled?: boolean; structuredEnabled?: boolean; onError?: () => void }) {
  const failure = () => { try { options.onError?.(); } catch { /* auxiliary output */ } };
  return (summary: ProgressSummary) => {
    let fields: LogFields, line: string;
    let eventName: string;
    try {
      eventName = `execution.progress.${summary.node.toLowerCase().replace(/ /g, '_')}`;
      const projection = projectLogFields(summary);
      if (!projection.ok || projection.fields.batchId !== summary.batchId || projection.fields.runId !== summary.runId
        || !/^[A-Za-z0-9_.:-]{1,128}$/.test(summary.identity)
        || !/^[A-Za-z][A-Za-z0-9 ]{0,80}$/.test(summary.node)
        || !/^[A-Za-z0-9_= .:/-]{0,1500}$/.test(summary.detail)
        || /(?:sk-|ghp_|github_pat_|Bearer|AKIA|:\/\/|\.\.)/i.test(`${summary.identity} ${summary.detail}`)) throw Error('progress_projection_failed');
      fields = projection.fields;
      if (summary.observation) {
        const observationFields = runObservationLogFields(summary.observation);
        const correlationKeys = ['projectId', 'phaseId', 'featureId', 'taskId', 'runId', 'attemptId', 'sessionId', 'batchId'] as const;
        const matching = observationFields && observationFields.runId === fields.runId && correlationKeys.every(key =>
          fields[key] === undefined || observationFields[key] === undefined || fields[key] === observationFields[key]);
        if (observationFields && matching) {
          const merged = projectLogFields({ ...fields, ...observationFields });
          if (merged.ok) {
            fields = merged.fields;
            eventName = `execution.progress.${summary.observation.node.replace(/\./g, '_')}`;
          }
        }
      }
      line = `${new Date(summary.at).toISOString()} ${summary.identity} | ${summary.node} | ${summary.detail} runId=${summary.runId}`;
    } catch { failure(); return; }
    if (options.structuredEnabled !== false && options.logger) {
      try {
        const result: unknown = options.logger.log('info', eventName, fields);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(result).catch(failure);
        }
      } catch { failure(); }
    }
    if (options.textEnabled !== false && options.append) {
      try { options.append(summary.batchId, line); } catch { failure(); }
    }
  };
}
