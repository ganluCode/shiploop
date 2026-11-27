import { createHash, randomBytes } from 'node:crypto';
import { createCompletedReceipt } from '../../ports/commands.js';
import { createResultRef } from '../../ports/command-receipts.js';
import type { AttemptRecord } from '../../ports/attempt-store.js';
import type { CommandProcessIdentity } from '../../ports/command-process.js';
import { StorageError } from '../../ports/errors.js';
import { createSqliteCommandReceiptAccess } from './command-receipts.js';
import type { SqliteStorageSession } from './session.js';

/** The startup lock is not process-stop proof. Journal each preflight Git launch. */
export function createPlanningPreparationJournal(session: SqliteStorageSession, attempt: AttemptRecord, now: () => number) {
  const receipts = createSqliteCommandReceiptAccess(session);
  function record(step: string, id: string, value: object) {
    session.transactWrite('PlanningPreparation.checkpoint', () => {
      const current = session.database.prepare('SELECT status,execution_version,owner_id,host_instance_id FROM attempts WHERE project_id=? AND id=?')
        .get(attempt.projectId, attempt.id) as { status: string; execution_version: number; owner_id: string; host_instance_id: string } | undefined;
      if (!current || current.status !== 'preparing' || current.execution_version !== attempt.executionVersion
        || current.owner_id !== attempt.owner || current.host_instance_id !== attempt.hostInstanceId) {
        throw new StorageError('conflict', 'PlanningPreparation', 'preparation_owner_changed');
      }
      const principalId = `core-planning-preparation-${step}`;
      const result = { attemptId: attempt.id, runId: attempt.runId, executionVersion: attempt.executionVersion, ...value };
      const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
      const previous = receipts.findReceiptByCommandId(principalId, id);
      if (previous) {
        if (previous.requestDigest !== digest) throw new StorageError('conflict', 'PlanningPreparation', 'checkpoint_identity_changed');
        return;
      }
      const time = new Date(now()).toISOString();
      receipts.saveReceiptInTransaction(createCompletedReceipt({ principalId, commandId: id, operation: 'planning.start',
        scope: { kind: 'project', projectId: attempt.projectId }, requestDigest: digest, issuedAt: time, completedAt: time,
        resultRef: createResultRef(randomBytes(32)), result }));
    });
  }
  return {
    begin() { record('begin', attempt.id, {}); },
    process(identity: CommandProcessIdentity) { record('process', identity.launchId, { identity }); },
    stop(identity: CommandProcessIdentity) { record('stop', identity.launchId, { identity }); },
    finish() {
      const pending = session.database.prepare(`SELECT p.command_id FROM command_receipts p WHERE p.project_id=?
        AND p.principal_id='core-planning-preparation-process' AND json_extract(p.result_json,'$.attemptId')=?
        AND NOT EXISTS (SELECT 1 FROM command_receipts s WHERE s.project_id=p.project_id
          AND s.principal_id='core-planning-preparation-stop' AND s.command_id=p.command_id
          AND json_extract(s.result_json,'$.attemptId')=json_extract(p.result_json,'$.attemptId')
          AND json_extract(s.result_json,'$.executionVersion')=json_extract(p.result_json,'$.executionVersion')
          AND json_extract(s.result_json,'$.identity')=json_extract(p.result_json,'$.identity')) LIMIT 1`).get(attempt.projectId, attempt.id);
      if (!pending) record('finished', attempt.id, { stopped: true });
    },
  };
}
