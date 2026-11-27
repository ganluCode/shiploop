import { describe, expect, it } from 'vitest';
import { createProgressEmitter } from '../../../packages/core/src/application/execution-progress-emitter.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import { createPinoStructuredLogger } from '../../../packages/core/src/adapters/logging/pino-structured-log.ts';
import { Writable } from 'node:stream';

const summary = { at: 1000, node: 'Task result', detail: 'event=3 status=passed', identity: 'P01-F01-T001',
  batchId: 'batch-1', projectId: 'project-1', runId: 'run-1', taskId: 'task-1', sequence: 3, stage: 'verification', status: 'passed' };

describe('execution progress summary', () => {
  it('projects a single summary to structured and legacy text', () => {
    const records: unknown[] = [], lines: string[] = [];
    const logger = createStructuredLogger({ sink: { write: r => { records.push(r); } }, clock: () => new Date(1000) });
    createProgressEmitter({ logger, append: (_id, line) => lines.push(line) })(summary);
    expect(records).toMatchObject([{ event: 'execution.progress.task_result', runId: 'run-1', taskId: 'task-1', sequence: 3, stage: 'verification', status: 'passed' }]);
    expect(lines[0]).toContain('P01-F01-T001 | Task result | event=3 status=passed runId=run-1');
  });
  it('writes structured JSON through the real Pino adapter', async () => {
    const lines: string[] = [];
    const output = createPinoStructuredLogger({ destination: new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } }) });
    createProgressEmitter({ logger: output.logger })(summary);
    expect(await output.flush()).toBe(true);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'execution.progress.task_result', runId: 'run-1', taskId: 'task-1' });
    await output.close();
  });
  it('isolates sinks and supports independent switches', () => {
    let writes = 0;
    const logger = { child() { return this; }, log() { writes++; throw Error('failure'); } };
    createProgressEmitter({ logger, append: () => { writes++; throw Error('failure'); } })(summary);
    expect(writes).toBe(2);
    createProgressEmitter({ logger, textEnabled: false })(summary);
    createProgressEmitter({ logger, structuredEnabled: false, append: () => { writes++; } })(summary);
    expect(writes).toBe(4);
  });
  it('drops unsafe or invalid summaries and permits missing optional fields', () => {
    const records: unknown[] = [], lines: string[] = [];
    const logger = createStructuredLogger({ sink: { write: r => { records.push(r); } } });
    const emit = createProgressEmitter({ logger, append: (_id, line) => lines.push(line) });
    emit({ ...summary, detail: 'token=sk-secret' });
    emit({ ...summary, at: NaN });
    expect(records).toHaveLength(0); expect(lines).toHaveLength(0);
    emit({ at: 1000, node: 'heartbeat', detail: 'activeAttempt=none', identity: 'F01', batchId: 'b', runId: 'r' });
    expect(records).toHaveLength(1); expect(lines).toHaveLength(1);
  });
});
