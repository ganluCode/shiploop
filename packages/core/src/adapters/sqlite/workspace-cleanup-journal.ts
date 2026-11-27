import {createHash,randomBytes} from 'node:crypto';
import {createCompletedReceipt} from '../../ports/commands.js';
import {createResultRef} from '../../ports/command-receipts.js';
import type {WorkspaceCleanerInput} from '../../ports/workspace-cleaner.js';
import type {SqliteStorageSession} from './session.js';
import {createSqliteCommandReceiptAccess} from './command-receipts.js';

/** Durable recovery material for the existing cleaner intent, independent of the caller's command. */
export function createWorkspaceCleanupJournal(session:SqliteStorageSession,now=Date.now){
  const receipts=createSqliteCommandReceiptAccess(session),principalId='core-workspace-clean-input';
  return {
    read(operationId:string):WorkspaceCleanerInput|undefined{
      const receipt=receipts.findReceiptByCommandId(principalId,operationId);
      return receipt?.status==='completed'?(receipt.result as {input?:WorkspaceCleanerInput}).input:undefined;
    },
    save(input:WorkspaceCleanerInput){
      session.transactWrite('WorkspaceCleanup.resumeInput',()=>{
        if(receipts.findReceiptByCommandId(principalId,input.operationId))return;
        const issuedAt=new Date(now()).toISOString();
        receipts.saveReceiptInTransaction(createCompletedReceipt({principalId,commandId:input.operationId,
          operation:'workspace.cleanup',scope:{kind:'project',projectId:input.identity.projectId},issuedAt,completedAt:issuedAt,
          requestDigest:createHash('sha256').update(JSON.stringify(input)).digest('hex'),resultRef:createResultRef(randomBytes(32)),result:{input}}));
      });
    },
  };
}
