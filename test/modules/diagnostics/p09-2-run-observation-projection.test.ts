import { progressFactsDatabase as baseDb } from '../../helpers/progress-facts-fixture.ts';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

it('[case:frozen-identity] does not attach an event without frozen run identity to the latest Run', () => {
  const box = createTempSandbox('p09-2-identity-');
  const db = baseDb();
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path, logger });
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'event-task', 'p', 'task.claimed', 'task', 't', null, null, 'scheduling', '{}', 3000);
    log.tick();
    expect(records).toHaveLength(0);
    expect(log.diagnostics().gaps).toContain('progress_identity_unknown');
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:cross-project] rejects an attempt/run mismatch instead of projecting onto another Run', () => {
  const box = createTempSandbox('p09-2-cross-project-');
  const db = baseDb();
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path, logger });
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'event-mismatch', 'p', 'task.claimed', 'task', 't', 'old', 'new-attempt', 'scheduling', '{}', 3000);
    log.tick();
    expect(records).toHaveLength(0);
    expect(log.diagnostics().gaps).toContain('progress_identity_mismatch');
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:dual-output] keeps the text output available when structured output fails', () => {
  const box = createTempSandbox('p09-2-output-');
  const db = baseDb();
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path,
    textEnabled: true, structuredEnabled: true,
    logger: { child: () => undefined as never, log: () => { throw new Error('sink down'); } },
    mirrorLogger: { child: () => undefined as never, log: () => { throw new Error('mirror down'); } },
    onError: () => undefined });
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'event-run', 'p', 'execution.run.resumed', 'run', 'new', 'new', null, 'execution', '{}', 3000);
    log.tick();
    expect(readFileSync(join(box.path, 'logs', 'batches', 'batch-new.log'), 'utf8')).toContain('P09-F02');
    expect(() => log.tick()).not.toThrow();
  } finally { log.close(); db.close(); box.cleanup(); }
});
