import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installObservationBoundary } from '../../helpers/p09-2/observation-boundary.ts';
import { validateResilienceScenario } from '../../helpers/p09-2/resilience-plan.ts';
import { createProgressLogWriter } from '../../../packages/core/src/adapters/fs/execution-progress-log.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';

for (const fault of ['node-write', 'cursor', 'close', 'serialization'] as const) {
  it(`[case:${fault}] arms only the real auxiliary boundary and restores it after failure`, () => {
    const root = mkdtempSync(join(tmpdir(), 'p09-boundary-contract-'));
    const controller = installObservationBoundary(root, validateResilienceScenario(`fault-${fault}`));
    const writer = createProgressLogWriter(root);
    const record = { event: 'execution.progress.task_claimed', eventId: 'logical', sequence: 1 };
    try {
      writer.appendStructured('before', JSON.stringify(record));
      expect(controller.inspect().fired).toBe(false);
      controller.arm();
      if (fault === 'cursor') expect(() => writer.saveCursor(1)).toThrow('controlled_cursor_failure');
      else if (fault === 'serialization') {
        const drops: string[] = [], records: unknown[] = [];
        const log = createStructuredLogger({ sink: { write(value) { records.push(value); } }, onDrop: code => drops.push(code) });
        log.log('info', record.event, { eventId: record.eventId, sequence: record.sequence });
        expect(drops).toContain('log_projection_failed'); expect(records).toEqual([]);
      } else expect(() => writer.appendStructured('during', JSON.stringify(record))).toThrow();
      expect(controller.inspect().fired).toBe(true);
      expect(controller.inspect().receipts).toEqual([expect.objectContaining({ boundary: fault, observed: true })]);
      // One controlled fault: later observation output is available without retrying any business work.
      writer.appendStructured('after', JSON.stringify(record));
    } finally { controller.restore(); rmSync(root, { recursive: true, force: true }); }
  });
}
