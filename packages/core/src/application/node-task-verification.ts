/** P03-7 / F-005: execute a confirmed Node check plan through CommandProcess. */
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import type { ArtifactFileStore } from '../ports/artifact-files.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { AtomicCommandStore } from '../ports/atomic-commands.js';
import type { FeatureVerificationExecutionInput, FeatureVerificationExecutor } from '../ports/feature-verification.js';
import type { BaselineCodeIdentity } from '../ports/baseline.js';
import type {
  CommandProcessHandle,
  CommandProcessIdentity,
  CommandProcessPort,
  CommandProcessReason,
  CommandProcessRequest,
  CommandProcessOutput,
} from '../ports/command-process.js';
import { CommandProcessError } from '../ports/command-process.js';
import type { VerificationStore, VerificationCheckSnapshotEntry, CheckResultStatus, VerificationBatchTerminalStatus } from '../ports/verification-store.js';
import { CHECK_OUTPUT_TAIL_MAX_CODE_POINTS } from '../ports/verification-store.js';
import { StorageError } from '../ports/errors.js';
import type { VerificationPlan, VerificationPlanCheck } from './verification-plan.js';
import type { BaselineEvidence } from './baseline-evidence.js';
import { BASELINE_OUTPUT_MAX_BYTES, createBaselineEvidenceCollector } from './baseline-evidence.js';
import { verificationReceipt } from './verification-observation.js';
import { debugEvent } from './execution-debug.js';
import { NODE_CHECK_DIAGNOSTIC_PREFIX, parseNodeCheckDiagnostic, type NodeCheckDiagnostic } from '../ports/node-check-diagnostic.js';

import type { VerificationStopControl } from '../ports/verification-stop.js';

const RESULT_LINE = 'SHIPLOOP_NODE_CHECK_RESULT=';
const RESULT_MAX_BYTES = 65_536;
const CHECK_TIMEOUT_MAX_MS = 3_600_000;

async function confirmsMissingTest(evidence: BaselineEvidence, argv: readonly string[], diagnostic?: NodeCheckDiagnostic | null): Promise<boolean> {
  if (evidence.exitCode !== 1 || evidence.signal !== null || evidence.tailTruncated) return false;
  const match = /^\[stderr\](?:Required test target missing|Missing confirmed test target): (test\/[\w./-]+\.test\.[cm]?[jt]sx?)\r?\n?$/.exec(evidence.tail);
  const target = diagnostic?.code === 'required_test_missing' ? diagnostic.target : diagnostic ? null : match?.[1];
  // A diagnostic is not enough: the absent path must be a target of this
  // exact frozen command, and its missing components are independently read.
  if (!target || !argv.includes(target) || !/^test\/[\w./-]+\.test\.[cm]?[jt]sx?$/.test(target)) return false;
  let path = evidence.execution.cwd;
  for (const part of target.split('/')) {
    if (!part || part === '.' || part === '..') return false;
  }
  for (const part of target.split('/')) {
    path = join(path, part);
    try {
      if ((await lstat(path)).isSymbolicLink()) return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }
  return false;
}

export interface NodeCheckReport {
  readonly schemaVersion: 1;
  readonly protocol: 'shiploop.node-check';
  readonly collected: true;
  readonly testCount: number;
  readonly targets: readonly string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function reportError(message: string): Error {
  // Never include report text or command output in a validation error.
  return new Error(`Node check report invalid: ${message}`);
}

/** The result protocol is deliberately independent of process exit text. */
export function validateNodeCheckReport(value: unknown, expectedTargets: readonly string[]): NodeCheckReport {
  if (!isObject(value)) throw reportError('object_required');
  const keys = Object.keys(value);
  if (keys.some(key => !['schemaVersion', 'protocol', 'collected', 'testCount', 'targets'].includes(key))) {
    throw reportError('unknown_field');
  }
  if (value.schemaVersion !== 1 || value.protocol !== 'shiploop.node-check' || value.collected !== true) {
    throw reportError(value.collected === false ? 'collected' : 'protocol_or_collection');
  }
  if (!Number.isSafeInteger(value.testCount) || Number(value.testCount) < 1) throw reportError('testCount');
  if (!Array.isArray(value.targets) || value.targets.length === 0 || value.targets.length > 4096 ||
      value.targets.some(target => typeof target !== 'string' || target.length === 0 || target.length > 4096 || /[\0\x00-\x1f\x7f]/.test(target))) {
    throw reportError('targets');
  }
  const targets = [...new Set(value.targets as string[])];
  const actual = new Set(targets);
  for (const target of expectedTargets) {
    if (typeof target !== 'string' || target.length === 0 || !actual.has(target)) throw reportError('target_coverage');
  }
  return { schemaVersion: 1, protocol: 'shiploop.node-check', collected: true, testCount: Number(value.testCount), targets };
}

export interface NodeTaskVerificationInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly runId: string;
  /** P03-9 / F-011：持久批次仍绑定历史 Run，停止控制可按 finalization Run 登记。 */
  readonly controlRunId?: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly executionVersion: number;
  readonly batchId: string;
  readonly operation: string;
  /** Evidence publication uses a UUID, independently of the business operation label. */
  readonly evidenceOperationId?: string;
  readonly codeDigest: string;
  /** Actual pre-runtime identity when the caller captured it; digest is only a compatibility fallback. */
  readonly codeIdentity?: BaselineCodeIdentity;
  readonly policyDigest: string;
  readonly environmentSummary: Readonly<Record<string, unknown>>;
  readonly plan: Pick<VerificationPlan, 'status' | 'selectedChecks'>;
  readonly targets: readonly string[];
  readonly startedAtUtcMs?: number;
  readonly signal?: AbortSignal;
  /** Feature final verification uses the full fallback snapshot instead of candidate mode. */
  readonly selectionMode?: 'candidates' | 'full_fallback';
  /** Called after all checks and before the immutable batch is finalized. */
  readonly assertCurrentIdentity?: () => Promise<boolean>;
  /** P03-9 / F-004：父 Run/Batch 的持久绝对截止时间；已到期不再启动检查。 */
  readonly deadlineUtcMs?: number;
  readonly deadlineLayer?: 'run' | 'batch';
}

export interface NodeTaskVerificationResult {
  readonly batchId: string;
  readonly status: 'passed' | 'failed' | 'error' | 'inconclusive';
  readonly results: readonly {
    readonly checkKey: string;
    readonly status: CheckResultStatus;
    readonly reason: string | null;
    readonly resultId: string;
    readonly testCount: number | null;
    readonly coveredDesigns?: readonly string[];
    readonly evidence: BaselineEvidence | null;
    /** Durable output reference retained when replaying a finalized batch. */
    readonly outputArtifactId?: string | null;
  }[];
}

type NodeEvidenceCollector = ReturnType<typeof createBaselineEvidenceCollector>;

export interface NodeTaskVerificationOptions {
  /** Check-scoped protocols report their own checkKey, not every sibling check. */
  readonly reportTargets?: 'batch' | 'check';
  readonly processes: CommandProcessPort;
  readonly verification: VerificationStore;
  readonly atomic: AtomicCommandStore;
  readonly artifacts: ArtifactStore;
  readonly files: ArtifactFileStore;
  readonly resolveCwd: (cwdRef: string | null) => Promise<string>;
  /** Returns only variables explicitly allowed by the confirmed environment reference. */
  readonly resolveEnvironment: (environmentRef: string | null) => Readonly<Record<string, string>>;
  readonly nowUtcMs?: () => number;
  readonly maxOutputBytes?: number;
  /** Optional shared Work resource gate. Its confirmation is part of the launch commit. */
  readonly workResources?: {
    readonly identity: unknown;
    readonly beginLaunchInTransaction?: (identity: unknown) => { readonly authorized: boolean; readonly invocationId: string | null };
    readonly confirmLaunchInTransaction: (identity: unknown, processIdentity: unknown) => { readonly authorized: boolean };
    readonly releaseUnstartedInTransaction?: (identity: unknown) => void;
    readonly releaseStoppedInTransaction?: (identity: unknown, evidence: unknown) => void;
  };
  /** Optional trusted durable identity hook for adapters which own Work fencing. */
  readonly confirmProcessIdentity?: (identity: CommandProcessIdentity) => Promise<void>;
  /** P03-9 / F-003：按 Run/Batch/Attempt/operation 中止受控检查并收集停止证据。 */
  readonly stopControl?: VerificationStopControl;
}

function snapshot(check: VerificationPlanCheck): VerificationCheckSnapshotEntry {
  return {
    checkKey: check.checkKey, scope: check.scope, kind: 'command', argv: [...check.argv], cwdRef: check.cwdRef,
    environmentRef: check.environmentRef, timeout: check.timeout, required: check.required,
    requirementRefs: [...check.requirementRefs],
  };
}
function codeIdentity(digest: string): BaselineCodeIdentity {
  return { headCommit: null, workingTreeDigest: digest, hasUncommittedChanges: false };
}
function protocolFrom(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  const line = value.trim();
  const json = line.startsWith(RESULT_LINE) ? line.slice(RESULT_LINE.length) : null;
  if (json === null) return undefined;
  try { return JSON.parse(json); } catch { return undefined; }
}

export async function observeNodeCheckProtocol(handle: CommandProcessHandle, expectedTargets: readonly string[]): Promise<{
  readonly handle: CommandProcessHandle;
  readonly report: NodeCheckReport | null;
  readonly emptyCheck: boolean;
  readonly diagnostic: NodeCheckDiagnostic | null;
  readonly invalidDiagnostic: boolean;
}> {
  let bytes = 0;
  let line = '';
  let found: unknown;
  let diagnosticValue: unknown;
  let diagnosticSeen = false;
  let conflictingDiagnostic = false;
  const observeLine = (candidate: string) => {
    if (candidate.startsWith(NODE_CHECK_DIAGNOSTIC_PREFIX)) {
      let value: unknown;
      try { value = JSON.parse(candidate.slice(NODE_CHECK_DIAGNOSTIC_PREFIX.length)); } catch { value = null; }
      if (diagnosticSeen && !isDeepStrictEqual(diagnosticValue, value)) conflictingDiagnostic = true;
      diagnosticSeen = true;
      diagnosticValue = value;
    } else {
      const parsed = protocolFrom(candidate);
      if (parsed !== undefined) found = parsed;
    }
  };
  const output: AsyncIterable<CommandProcessOutput> = {
    async *[Symbol.asyncIterator]() {
      for await (const item of handle.output) {
        if (item.stream === 'stdout' && bytes < RESULT_MAX_BYTES) {
          const chunk = item.bytes.subarray(0, Math.max(0, RESULT_MAX_BYTES - bytes));
          const text = Buffer.from(chunk).toString('utf8');
          bytes += chunk.byteLength;
          line = (line + text).slice(-RESULT_MAX_BYTES);
          for (const candidate of line.split(/\r?\n/).slice(0, -1)) {
            observeLine(candidate);
          }
          line = line.includes('\n') ? line.slice(line.lastIndexOf('\n') + 1) : line;
          // Parse partial final lines only after stream completion; split JSON
          // chunks must not become a permanent malformed diagnostic.
        }
        yield item;
      }
      if (line) observeLine(line);
    },
  };
  const wrapped = { ...handle, output } as CommandProcessHandle;
  // Parsing is complete only after the bounded collector drains the process stream.
  return { handle: wrapped,
    get report() { try { return diagnosticSeen || found === undefined ? null : validateNodeCheckReport(found, expectedTargets); } catch { return null; } },
    get diagnostic() { return conflictingDiagnostic || found !== undefined ? null : parseNodeCheckDiagnostic(diagnosticValue, expectedTargets); },
    get invalidDiagnostic() { return diagnosticSeen && (conflictingDiagnostic || found !== undefined || parseNodeCheckDiagnostic(diagnosticValue, expectedTargets) === null); },
    get emptyCheck() {
      if (!found || typeof found !== 'object' || (found as Record<string, unknown>).testCount !== 0) return false;
      try { validateNodeCheckReport({ ...found, testCount: 1 }, expectedTargets); return true; } catch { return false; }
    },
  };
}

export function createNodeTaskVerificationExecutor(options: NodeTaskVerificationOptions) {
  const now = options.nowUtcMs ?? Date.now;
  const maxOutput = options.maxOutputBytes ?? BASELINE_OUTPUT_MAX_BYTES;
  if (!Number.isSafeInteger(maxOutput) || maxOutput < 1 || maxOutput > BASELINE_OUTPUT_MAX_BYTES) throw new TypeError('invalid output budget');
  const evidence: NodeEvidenceCollector = createBaselineEvidenceCollector({ artifacts: options.artifacts, files: options.files, maxOutputBytes: maxOutput, nowMs: now });
  const pending = new Map<string, { input: unknown; signal: AbortSignal | undefined;
    identity: NodeTaskVerificationInput['assertCurrentIdentity']; promise: Promise<NodeTaskVerificationResult> }>();

  function start(input: NodeTaskVerificationInput): Promise<NodeTaskVerificationResult> {
    const key = JSON.stringify([input.projectId, input.batchId]);
    const { signal, assertCurrentIdentity, ...facts } = input;
    let frozen: unknown;
    try { frozen = structuredClone(facts); } catch { return Promise.reject(new TypeError('invalid verification request')); }
    const current = pending.get(key);
    if (current) {
      if (current.signal !== signal || current.identity !== assertCurrentIdentity || !isDeepStrictEqual(current.input, frozen)) {
        return Promise.reject(new Error('Verification batch request identity mismatch'));
      }
      return current.promise;
    }
    const captured = { ...(frozen as NodeTaskVerificationInput), signal, assertCurrentIdentity };
    const promise = Promise.resolve().then(() => startOnce(captured)).finally(() => pending.delete(key));
    pending.set(key, { input: frozen, signal, identity: assertCurrentIdentity, promise });
    return promise;
  }

  async function confirm(identity: CommandProcessIdentity): Promise<{ readonly launchId: string }> {
    if (options.workResources) {
      const result = options.atomic.transact('verification.confirm-process', tx => {
        const confirmed = options.workResources!.confirmLaunchInTransaction(options.workResources!.identity, identity);
        if (!confirmed.authorized) throw new CommandProcessError('confirmation_failed');
        return confirmed;
      });
      if (!result.authorized) throw new CommandProcessError('confirmation_failed');
    } else if (options.confirmProcessIdentity) {
      await options.confirmProcessIdentity(identity);
    } else {
      throw new CommandProcessError('confirmation_failed');
    }
    return { launchId: identity.launchId };
  }

  async function startOnce(input: NodeTaskVerificationInput): Promise<NodeTaskVerificationResult> {
    const checks = input.plan.selectedChecks;
    const batchInput = {
      batchId: input.batchId, projectId: input.projectId, featureId: input.featureId, runId: input.runId,
      taskId: input.taskId, attemptId: input.attemptId, executionVersion: input.executionVersion, operation: input.operation,
      codeDigest: input.codeDigest, policyDigest: input.policyDigest, environmentSummary: {
        ...input.environmentSummary, ...(input.controlRunId ? { verificationControlRunId: input.controlRunId } : {}),
      },
      checkSnapshot: checks.map(snapshot), selection: { schemaVersion: 1 as const,
        mode: input.selectionMode ?? 'candidates',
        reason: input.plan.status === 'ready' ? 'confirmed verification plan' : 'plan rejected', selectedCheckKeys: checks.map(check => check.checkKey) },
      startedAtUtcMs: input.plan.status !== 'ready' || checks.length === 0 || input.signal?.aborted
        || input.deadlineUtcMs !== undefined && now() >= input.deadlineUtcMs ? null : input.startedAtUtcMs ?? now(),
    };
    const mutation = options.atomic.transact('verification.create-batch', tx => {
      let existing;
      try { existing = options.verification.getVerificationBatch(input.projectId, input.batchId); }
      catch (error) { if (!(error instanceof StorageError) || error.kind !== 'not_found') throw error; }
      // When replaying, the original start time belongs to the persisted batch.
      // An explicit different start still conflicts in the store.
      const startedAtUtcMs = input.startedAtUtcMs === undefined && existing?.startedAtUtcMs !== undefined
        ? existing.startedAtUtcMs : batchInput.startedAtUtcMs;
      return options.verification.createVerificationBatchInTransaction(tx, { ...batchInput, startedAtUtcMs });
    });
    const records: NodeTaskVerificationResult['results'][number][] = [];
    let batch = options.verification.getVerificationBatch(input.projectId, input.batchId);
    if (!mutation.created && batch.status !== 'running') {
      const historical = options.verification.listCheckResults(input.projectId, input.batchId);
      return { batchId: input.batchId, status: batch.status as NodeTaskVerificationResult['status'], results: historical.map(result => ({
        checkKey: result.checkKey, status: result.status, reason: 'replayed', resultId: result.id, testCount: null, evidence: null,
        outputArtifactId: result.outputArtifactId,
      })) };
    }
    // Another executor may own a running batch even before its first result is
    // saved. Only the existing in-process Promise can be joined safely.
    if (!mutation.created) throw new Error('Verification batch already exists and is still running');
    if (batch.startedAtUtcMs !== null) observe(batch, 'started', input.controlRunId);
    const registration = options.stopControl?.begin({
      projectId: input.projectId, runId: input.controlRunId ?? input.runId, batchId: input.batchId,
      attemptId: input.attemptId, executionVersion: input.executionVersion, operation: input.operation,
    });
    const signal = registration === undefined ? input.signal
      : input.signal === undefined ? registration.signal : AbortSignal.any([input.signal, registration.signal]);
    try {
      if (input.plan.status !== 'ready' || checks.length === 0) {
        for (const check of checks) {
          const notRun = await saveNotRun(input, check, 'plan_not_ready');
          records.push(notRun);
          registration?.record({ checkKey: check.checkKey, launched: false, stopConfirmed: true,
            exitCode: null, signal: null, forced: null, reason: 'plan_not_ready', gaps: [] });
        }
        const final = finalize(input, batch.revision, 'inconclusive', checks.length === 0 ? 'empty_check_set' : 'plan_not_ready');
        return { batchId: input.batchId, status: final.status as NodeTaskVerificationResult['status'], results: records };
      }
      for (const check of checks) {
        if (signal?.aborted) {
          const notRun = await saveNotRun(input, check, 'cancelled');
          records.push(notRun);
          registration?.record({ checkKey: check.checkKey, launched: false, stopConfirmed: true,
            exitCode: null, signal: null, forced: null, reason: 'cancelled', gaps: [] });
          continue;
        }
        // P03-9 / F-004：父 Run/Batch 已到期时不再启动新检查；已启动的检查
        // 由其自身 timeout 与父 deadline 取较小者，按实际触发的层归因。
        const deadlineReason = input.deadlineUtcMs === undefined
          ? null
          : `${input.deadlineLayer ?? 'run'}_deadline_reached`;
        if (deadlineReason !== null && now() >= input.deadlineUtcMs!) {
          const notRun = await saveNotRun(input, check, deadlineReason);
          records.push(notRun);
          registration?.record({ checkKey: check.checkKey, launched: false, stopConfirmed: true,
            exitCode: null, signal: null, forced: null, reason: deadlineReason, gaps: [] });
          continue;
        }
        const result = await runCheck(input, check, signal);
        records.push(result);
        const evidence = result.evidence;
        registration?.record({ checkKey: check.checkKey, launched: evidence !== null,
          stopConfirmed: evidence?.stopConfirmed === true,
          exitCode: evidence?.exitCode ?? null, signal: evidence?.signal ?? null,
          forced: evidence?.signal === 'SIGKILL' ? true : null, reason: result.reason,
          gaps: evidence !== null && !evidence.stopConfirmed ? ['verifier_stop_unconfirmed'] : [] });
        batch = options.verification.getVerificationBatch(input.projectId, input.batchId);
        if (result.evidence === null || result.evidence.stopConfirmed !== true) break;
      }
      const status: NodeTaskVerificationResult['status'] = records.some(item => item.status === 'error') ? 'error'
        : records.some(item => item.status === 'failed') ? 'failed'
        : records.some(item => item.status !== 'passed') ? 'inconclusive' : 'passed';
      const identityStillCurrent = input.assertCurrentIdentity === undefined || await input.assertCurrentIdentity();
      const covered = new Set(records.flatMap(item => item.coveredDesigns ?? []));
      const ids = input.environmentSummary.designTestIds;
      const uncovered = Array.isArray(ids) && ids.some(id => !covered.has(id));
      const reviewFailed = status === 'passed' && (uncovered || (Array.isArray(input.environmentSummary.designFailures)
        && input.environmentSummary.designFailures.length > 0));
      const finalStatus = !identityStillCurrent ? 'inconclusive' : reviewFailed ? 'failed' : status;
      const reasons = records.map(item => item.reason);
      const reason = reasons.includes('stop_unconfirmed') ? 'stop_unconfirmed'
        : reasons.find(item => item === 'cancelled' || item === 'timed_out' || item?.endsWith('_deadline_reached'))
          ?? (identityStillCurrent ? reasons.find(item => item !== null) ?? null : 'source_changed');
      const final = finalize(input, batch.revision, finalStatus as VerificationBatchTerminalStatus,
        identityStillCurrent && reviewFailed ? (uncovered ? 'design_test_missing' : 'design_review_failed') : reason);
      return { batchId: input.batchId, status: final.status as NodeTaskVerificationResult['status'], results: records };
    } finally {
      registration?.complete();
    }
  }

  function observe(batch: import('../ports/verification-store.js').VerificationBatchRecord,
    phase: 'started' | 'finished', controlRunId?: string, reason: string | null = null) {
    try { options.verification.recordObservation?.(verificationReceipt(batch, phase, controlRunId, reason)); }
    catch { /* An operational receipt failure never reruns checks or changes their result. */ }
  }
  function finalize(input: NodeTaskVerificationInput, revision: number, status: VerificationBatchTerminalStatus, reason: string | null) {
    const batch = options.atomic.transact('verification.finalize-batch', tx => options.verification.finalizeVerificationBatchInTransaction(tx, {
      projectId: input.projectId, batchId: input.batchId, expectedRevision: revision, status, endedAtUtcMs: now(),
    }));
    observe(batch, 'finished', input.controlRunId, reason);
    return batch;
  }
  async function saveNotRun(input: NodeTaskVerificationInput, check: VerificationPlanCheck, reason: string) {
    const resultId = randomUUID();
    const saved = options.atomic.transact('verification.save-result', tx => options.verification.saveCheckResultInTransaction(tx, {
      resultId, projectId: input.projectId, batchId: input.batchId, checkKey: check.checkKey, status: 'not_run',
      exitCode: null, signal: null, timedOut: false, outputArtifactId: null, outputTail: null, startedAtUtcMs: null, endedAtUtcMs: null,
    }));
    return { checkKey: check.checkKey, status: saved.result.status, reason, resultId: saved.result.id, testCount: null, evidence: null };
  }
  async function runCheck(input: NodeTaskVerificationInput, check: VerificationPlanCheck, signal?: AbortSignal) {
    const started = now();
    const deadlineRemaining = input.deadlineUtcMs === undefined
      ? null
      : Math.max(0, input.deadlineUtcMs - now());
    const checkLimitMs = Math.min(check.timeout, CHECK_TIMEOUT_MAX_MS);
    const effectiveTimeoutMs = deadlineRemaining === null
      ? checkLimitMs
      : Math.max(1, Math.min(checkLimitMs, deadlineRemaining));
    const boundedByParentDeadline = deadlineRemaining !== null && deadlineRemaining < checkLimitMs;
    let request: CommandProcessRequest | undefined;
    let captured: BaselineEvidence | null = null;
    let reason: string | null = null;
    let status: CheckResultStatus = 'inconclusive';
    let handle: CommandProcessHandle | undefined;
    let identityConfirmed = false;
    let testCount: number | null = null;
    let coveredDesigns: string[] = [];
    try {
      request = {
        argv: [...check.argv], cwd: await options.resolveCwd(check.cwdRef),
        environment: { ...options.resolveEnvironment(check.environmentRef) }, timeoutMs: effectiveTimeoutMs,
        maxInputBytes: 65_536, maxOutputBytes: maxOutput,
      };
      if (options.workResources?.beginLaunchInTransaction) {
        const launch = options.atomic.transact('verification.begin-launch', () =>
          options.workResources!.beginLaunchInTransaction!(options.workResources!.identity));
        if (!launch.authorized || launch.invocationId === null) throw new CommandProcessError('confirmation_failed');
      }
      handle = await options.processes.start(request, async identity => {
        options.atomic.transact('verification.confirm-check-process', tx => {
          options.verification.confirmCheckProcessInTransaction?.(tx, {
            projectId: input.projectId, batchId: input.batchId, checkKey: check.checkKey, processIdentity: identity,
          });
        });
        const confirmed = await confirm(identity);
        identityConfirmed = true;
        return confirmed;
      }, signal);
      const observed = await observeNodeCheckProtocol(handle,
        options.reportTargets === 'check' ? [check.checkKey] : input.targets);
      captured = await evidence.collect({ projectId: input.projectId, operationId: input.evidenceOperationId ?? input.operation, checkKey: check.checkKey,
        request, handle: observed.handle, environmentRef: check.environmentRef,
        codeIdentity: input.codeIdentity ?? codeIdentity(input.codeDigest) });
      // 报告解析在输出流排空后完成（observeProtocol 的 report 是惰性 getter）：
      // 覆盖计数必须在采集后读取，否则收集到的 testCount 永远丢失。
      testCount = observed.report?.testCount ?? null;
      if (check.required && observed.report) {
        const tags = observed.report.targets.filter(target => /^design:[a-f0-9]{16}$/.test(target));
        if (tags.length <= observed.report.testCount) coveredDesigns = tags.map(tag => tag.slice(7));
      }
      const resultReason: CommandProcessReason | null = captured.processReason;
      if (!captured.stopConfirmed) reason = 'stop_unconfirmed';
      else if (resultReason === 'missing_command' || resultReason === 'permission_denied' || resultReason === 'spawn_failed') { status = 'error'; reason = resultReason; }
      else if (resultReason === 'timed_out') {
        status = 'error';
        reason = boundedByParentDeadline ? `${input.deadlineLayer ?? 'run'}_deadline_reached` : resultReason;
      }
      else if (resultReason === 'cancelled' || resultReason === 'output_overflow') reason = resultReason;
      else if (!captured.integrity.complete || !captured.output || captured.report === null) reason = 'evidence_incomplete';
      else if (observed.invalidDiagnostic) reason = 'invalid_result_protocol';
      else if (observed.emptyCheck) reason = 'empty_check_set';
      else if (observed.report === null && await confirmsMissingTest(captured, check.argv, observed.diagnostic)) {
        status = 'failed';
        reason = 'required_test_missing';
      } else if (observed.diagnostic && observed.diagnostic.code !== 'required_test_missing' && captured.exitCode === 1 && captured.signal === null) {
        status = 'error'; reason = observed.diagnostic.code;
      } else if (observed.report === null) reason = 'invalid_result_protocol';
      else if (captured.exitCode === 0 && captured.signal === null) status = 'passed';
      else if (captured.exitCode !== 0) { status = 'failed'; reason = 'check_failed'; }
      else reason = 'inconclusive_process_result';
      if (captured?.stopConfirmed === true && options.workResources?.releaseStoppedInTransaction) {
        options.atomic.transact('verification.release-stopped', () => {
          options.workResources!.releaseStoppedInTransaction!(options.workResources!.identity, captured);
        });
      }
    } catch (error) {
      if (!identityConfirmed && options.workResources?.releaseUnstartedInTransaction) {
        options.atomic.transact('verification.release-unstarted', () => {
          options.workResources!.releaseUnstartedInTransaction!(options.workResources!.identity);
        });
      }
      if (error instanceof CommandProcessError) { reason = error.reason; status = 'inconclusive'; }
      else { reason = 'spawn_failed'; status = 'error'; }
      if (handle) await handle.cancel().catch(() => undefined);
    }
    const saved = options.atomic.transact('verification.save-result', tx => options.verification.saveCheckResultInTransaction(tx, {
      resultId: randomUUID(), projectId: input.projectId, batchId: input.batchId, checkKey: check.checkKey, status,
      exitCode: captured?.exitCode ?? null, signal: captured?.signal ?? null, timedOut: captured?.timedOut === true,
      outputArtifactId: captured?.output?.artifactId ?? null,
      outputTail: captured?.tail ? [...stripVTControlCharacters(captured.tail)
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')]
        .slice(-CHECK_OUTPUT_TAIL_MAX_CODE_POINTS).join('') || null : null,
      startedAtUtcMs: captured?.startedAtUtcMs ?? started, endedAtUtcMs: captured?.endedAtUtcMs ?? now(),
    }));
    debugEvent('verification.check.result', { checkKey: check.checkKey, batchId: input.batchId,
      status: saved.result.status, reason, evidenceRef: captured?.output?.artifactId ?? null,
      stopConfirmed: captured?.stopConfirmed === true, exitCode: captured?.exitCode ?? null, testCount });
    return {
      checkKey: check.checkKey, status: saved.result.status, reason, resultId: saved.result.id,
      testCount, evidence: captured, ...(coveredDesigns.length ? { coveredDesigns } : {}),
    };
  }
  return { start };
}

/**
 * Adapter for Feature final verification. The durable verifier remains the same
 * trusted process/Artifact implementation; the feature coordinator supplies a
 * full_fallback plan and a provenance anchor required by the legacy Task-shaped
 * storage schema. The anchor is never used as the Feature subject or as Task
 * completion evidence.
 */
export function createFeatureNodeVerificationExecutor(options: NodeTaskVerificationOptions & {
  readonly resolveFeatureAttempt: (input: FeatureVerificationExecutionInput) => { readonly taskId: string; readonly attemptId: string };
}): FeatureVerificationExecutor {
  const taskExecutor = createNodeTaskVerificationExecutor(options);
  return {
    async start(input) {
      const anchor = options.resolveFeatureAttempt(input);
      const result = await taskExecutor.start({
        signal: input.signal,
        projectId: input.projectId, featureId: input.featureId, runId: input.runId,
        taskId: anchor.taskId, attemptId: anchor.attemptId, executionVersion: input.executionVersion,
        deadlineUtcMs: input.deadlineUtcMs,
        batchId: input.batchId, operation: input.operation, evidenceOperationId: randomUUID(), codeDigest: input.codeIdentity.codeDigest,
        codeIdentity: {
          headCommit: input.codeIdentity.headCommit,
          workingTreeDigest: input.codeIdentity.codeDigest,
          hasUncommittedChanges: true,
        } satisfies BaselineCodeIdentity,
        policyDigest: input.policyDigest, environmentSummary: input.environmentSummary,
        plan: { status: input.plan.status, selectedChecks: input.plan.selectedChecks }, targets: input.targets,
        selectionMode: 'full_fallback', assertCurrentIdentity: input.assertCurrentIdentity,
      });
      return {
        batchId: result.batchId, status: result.status,
        results: result.results.map(item => ({ checkKey: item.checkKey, status: item.status, resultId: item.resultId,
          outputArtifactId: item.outputArtifactId ?? item.evidence?.output?.artifactId ?? null })),
      };
    },
  };
}
