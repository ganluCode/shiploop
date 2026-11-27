/**
 * P03-9 / F-008 resume 现场只读端口（ports 契约层：类型与窄接口，无 I/O）。
 *
 * 读取结果只用于写事务外的重新授权；不授予启动/释放/结算权限。所有身份均来自
 * Core 权威存储，不接受客户端路径、原生库路径或自报停止事实。
 */
import type { AttemptRecord, WorkspaceLeaseRecord } from './attempt-store.js';
import type { ExecutionBatchRecord, RunRecord } from './execution-store.js';
import type { FeatureRecord } from './plan-store.js';

export interface ExecutionResumeFactsRequest {
  readonly projectId: string;
  readonly targetKind: 'run' | 'batch' | 'feature';
  readonly targetId: string;
}

export interface ExecutionResumeWorkspaceFacts {
  readonly uncreatedProof?: string;
  readonly workspaceId: string;
  readonly revision: number;
  readonly status: string;
  readonly repositoryBindingId: string;
  readonly repositoryBindingRevision: number;
  readonly repoIdentity: string;
  readonly canonicalPath: string;
  readonly gitCommonDir: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly headCommit: string | null;
  readonly codeDigest: string | null;
  readonly runId: string;
  readonly attemptId: string;
}

export interface ExecutionResumeFacts {
  readonly projectId: string;
  readonly projectStatus: string;
  readonly targetKind: 'run' | 'batch' | 'feature';
  readonly target: RunRecord | ExecutionBatchRecord | FeatureRecord;
  readonly batch: ExecutionBatchRecord;
  readonly runs: readonly RunRecord[];
  readonly workspace: ExecutionResumeWorkspaceFacts | null;
  readonly activeAttempts: readonly AttemptRecord[];
  readonly attemptsWithLeases: readonly AttemptRecord[];
  readonly leases: readonly WorkspaceLeaseRecord[];
  readonly dispatchOccupied?: boolean;
  /** P05-1 / F-010：planning Run 的上下文/Task/Feature 只读事实（非 planning Run 为 null）。 */
  readonly planning?: {
    readonly contextStatus: string;
    readonly candidateId: string;
    readonly inputDigest: string;
    readonly targetRevision: number;
    readonly planDigest: string | null;
    readonly planningTaskId: string;
    readonly taskStatus: string;
    readonly taskRevision: number;
    readonly taskExecutionVersion: number;
    readonly taskManualBlock: boolean;
    readonly featureStatus: string;
    readonly featurePlanDigest: string | null;
    readonly featureRevision: number;
    readonly attemptCount: number;
  } | null;
}

export interface ExecutionResumeFactsReader {
  /** Trusted synchronous authority seal; valid both outside and inside receipt CAS.
   * Excludes Git operation rows so recording the operation cannot revoke itself.
   */
  readFinalizationFence?(projectId: string, runId: string): string;
  readFacts(request: ExecutionResumeFactsRequest): ExecutionResumeFacts;
}
