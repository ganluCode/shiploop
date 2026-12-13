import { createHash, randomBytes } from 'node:crypto';
import type { CommandTransaction } from '../ports/atomic-commands.js';
import { createCompletedReceipt } from '../ports/commands.js';
import { createResultRef, stableCanonicalJson } from '../ports/command-receipts.js';

export const PLANNING_VALIDATION_PRINCIPAL = 'core-planning-result-validation';
export const PLANNING_DIAGNOSTIC_PRINCIPAL = 'core-planning-submit-diagnostic';
export interface PlanningResultValidation {
  readonly outcome: 'passed' | 'content_failure' | 'blocked';
  readonly reason: string;
  readonly field?: string;
  readonly policyDigest: string;
}

/** Core-only journal, written in the same transaction as the decision it explains. */
export function savePlanningJournal(tx: CommandTransaction, principalId: string, commandId: string,
  projectId: string, result: Readonly<Record<string, unknown>>, now: number): void {
  if (tx.findReceipt(principalId, commandId)) return;
  tx.saveReceipt(createCompletedReceipt({ principalId, commandId, operation: 'planning.start',
    scope: { kind: 'project', projectId },
    requestDigest: createHash('sha256').update(stableCanonicalJson(result)).digest('hex'),
    issuedAt: new Date(now).toISOString(), completedAt: new Date(now).toISOString(),
    resultRef: createResultRef(randomBytes(32)), result }));
}
