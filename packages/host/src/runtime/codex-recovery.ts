/** Trusted Core recovery handoff. No native discovery, private DB reads or credential copying. */
import { CODEX_CURRENT_CLI_VERSION, isSupportedCodexCliVersion } from './codex-capabilities.js';
import { createHash } from 'node:crypto';
import { RuntimeError, stableStringify, validateRuntimeRecoveryDecision, validateRuntimeRecoveryRecording } from 'shiploop-core';
import type { RuntimeExecutionRequest, RuntimeRecoveryReference, RuntimeRecoveryDecision, RuntimeRecoveryRecording } from 'shiploop-core';

export interface CodexRecoveryLease {
  readonly source: RuntimeRecoveryReference;
  /** Already evaluated by Core. Adapter never invents fallback permission. */
  readonly decision: RuntimeRecoveryDecision;
  readonly authority: { readonly projectId: string; readonly taskId: string; readonly taskStatus: string;
    readonly previousAttemptId: string; readonly previousSessionId: string };
  readonly stopped: string;
  /** Verified through the existing resource-stop/artifact channel, not CLI exit inference. */
  readonly stopEvidenceVerified: boolean;
  readonly workspaceAllowed: boolean;
  readonly exclusive: boolean;
  readonly writer: Pick<RuntimeExecutionRequest, 'sessionId' | 'invocationId' | 'executionVersion' | 'identity' | 'owner'>;
  /** Trusted format parser output bound to these immutable bytes. Not client/model data.
   * Parser must reject corrupt archives and uncertain tool operations. Stable event IDs
   * must be verified for the selected CLI profile; no current production profile is verified.
   */
  readonly archive: { readonly bytes: Uint8Array; readonly valid: boolean; readonly sessionId: string;
    readonly provider: string; readonly model: string; readonly cliVersion: string;
    readonly format: string; readonly formatVersion: string; readonly entryCount: number;
    readonly lastEntryId: string | null; readonly inheritedEventIds: readonly string[];
    readonly pendingToolOperations: 'none' | 'unknown';
    readonly usageScope: 'current_turn' | 'unknown' };
  /** Fresh stop, workspace/lease and sole-writer check; retained until Core retires the invocation. */
  readonly assertCurrent: () => Promise<void>;
}
export interface CodexRecoveryOptions {
  /** Scoped trusted resolver, using existing Core source authorization and recovery decision. */
  readonly resolve: (request: RuntimeExecutionRequest) => Promise<CodexRecoveryLease>;
}
function reject(reason: string): never { throw new RuntimeError('configuration', reason); }
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
const token = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s);
export interface CodexPreparedRecovery {
  readonly decision: RuntimeRecoveryDecision;
  readonly nativeId: string | null;
  readonly recording: RuntimeRecoveryRecording;
  readonly inheritedEventIds: readonly string[];
  readonly usageScope: 'current_turn' | 'unknown';
  readonly assertCurrent: () => Promise<void>;
}
export async function prepareCodexRecovery(request: RuntimeExecutionRequest, options?: CodexRecoveryOptions, cliVersion: string | null = CODEX_CURRENT_CLI_VERSION): Promise<CodexPreparedRecovery> {
  if (!isSupportedCodexCliVersion(cliVersion)) reject('codex_version_incompatible');
  const selection = request.recovery;
  const source = selection.mode === 'new' ? null : selection.source ?? null;
  let decision: RuntimeRecoveryDecision = { mode: 'new', reasons: [selection.mode === 'new' ? 'explicit_new' : 'source:missing'] };
  let lease: CodexRecoveryLease | undefined;
  let assertCurrent = async () => {};
  if (selection.mode !== 'new' && selection.kind === 'checkpoint') reject('codex_checkpoint_unsupported');
  if (source) {
    if (!options) reject('codex_recovery_source_unavailable');
    try { lease = await options.resolve(structuredClone(request)); }
    catch { reject('codex_recovery_source_unavailable'); }
    if (!lease || request.identity.purpose !== 'work' || source.purpose !== 'work' ||
      source.sourceProjectId !== request.projectId || source.sourceTaskId !== request.identity.taskId ||
      source.sourceAttemptId === request.identity.attemptId || source.sourceSessionId === request.sessionId ||
      source.runtime !== 'codex' || stableStringify(lease.source) !== stableStringify(source)) reject('codex_source_identity_mismatch');
    const a = lease.authority;
    if (a.projectId !== request.projectId || a.taskId !== request.identity.taskId || a.taskStatus !== 'unfinished' ||
      a.previousAttemptId !== source.sourceAttemptId || a.previousSessionId !== source.sourceSessionId) reject('codex_source_not_unfinished');
    const check = () => {
      if (lease!.stopped !== 'confirmed' || lease!.stopEvidenceVerified !== true) reject('codex_source_stop_unconfirmed');
      if (lease!.workspaceAllowed !== true || lease!.exclusive !== true || stableStringify(lease!.writer) !== stableStringify({
        sessionId: request.sessionId, invocationId: request.invocationId, executionVersion: request.executionVersion,
        identity: request.identity, owner: request.owner })) reject('codex_writer_not_exclusive');
    };
    check();
    // Snapshot all facts: asynchronous authority rechecks cannot silently change the source/boundary.
    if (!(lease.archive.bytes instanceof Uint8Array) || lease.archive.bytes.byteLength > 8_388_608
      || lease.archive.inheritedEventIds.length > 20_000) reject('codex_recovery_archive_corrupt');
    const fingerprint = () => stableStringify({ ...lease, archive: { ...lease!.archive,
      bytes: createHash('sha256').update(lease!.archive.bytes).digest('hex') }, assertCurrent: null });
    const snapshot = fingerprint();
    assertCurrent = async () => {
      check();
      try { await lease!.assertCurrent(); } catch { reject('codex_recovery_authority_changed'); }
      check();
      if (snapshot !== fingerprint()) reject('codex_recovery_authority_changed');
    };
    await assertCurrent();
    decision = validateRuntimeRecoveryDecision(lease.decision);
    if (decision.mode === 'rejected' || (decision.mode === 'new' && selection.mode !== 'auto')) reject('codex_recovery_rejected');
    if (decision.mode === 'resume') {
      if (decision.kind !== 'conversation') reject('codex_checkpoint_unsupported');
      const archive = lease.archive;
      if (archive.pendingToolOperations !== 'none') reject('codex_recovery_tool_state_unknown');
      if (source.provider !== request.strategy.provider || source.model !== request.strategy.model ||
        archive.provider !== request.strategy.provider || archive.model !== request.strategy.model) reject('codex_recovery_model_mismatch');
      if (source.nativeFormat !== 'codex-rollout' || source.nativeFormatVersion !== '0.155.1' ||
        archive.cliVersion !== cliVersion || archive.cliVersion !== source.nativeFormatVersion || archive.format !== source.nativeFormat || archive.formatVersion !== source.nativeFormatVersion) reject('codex_recovery_version_incompatible');
      if (archive.bytes.byteLength === 0 || archive.bytes.byteLength > 8_388_608 || archive.valid !== true ||
        createHash('sha256').update(archive.bytes).digest('hex') !== source.sourceDigest) reject('codex_recovery_archive_corrupt');
      if (!token(source.providerSessionId) || archive.sessionId !== source.providerSessionId) reject('codex_recovery_native_identity');
      if (!Number.isSafeInteger(archive.entryCount) || archive.entryCount < 0 ||
        (archive.lastEntryId !== null && !token(archive.lastEntryId)) || archive.inheritedEventIds.length > 20_000 ||
        archive.inheritedEventIds.some(id => !token(id)) || new Set(archive.inheritedEventIds).size !== archive.inheritedEventIds.length ||
        !['current_turn', 'unknown'].includes(archive.usageScope)) reject('codex_recovery_boundary_invalid');
    }
  }
  const resumed = decision.mode === 'resume';
  const recording = freeze(validateRuntimeRecoveryRecording({ schemaVersion: 1, requestedMode: selection.mode, source, decision,
    sourceWatermark: null, sourceGaps: [], nativeSourceWatermark: resumed ? { entryCount: lease!.archive.entryCount, lastEntryId: lease!.archive.lastEntryId } : null,
    sourceSdkVersion: source?.nativeFormatVersion ?? null, sdkVersion: cliVersion, nativeFormat: source?.nativeFormat ?? null,
    nativeFormatVersion: source?.nativeFormatVersion ?? null, providerSessionId: resumed ? source!.providerSessionId : null,
    actualProvider: request.strategy.provider, actualModel: request.strategy.model, historicalUsage: 'excluded_unknown_scope',
    newEvents: { firstSequence: 1, scope: 'current_invocation' }, coverage: 'partial', gaps: ['source_watermark_unknown',
      ...(resumed && lease!.archive.usageScope === 'unknown' ? ['usage_baseline_unknown'] : [])] }));
  return Object.freeze({ decision: recording.decision!, recording, nativeId: resumed ? source!.providerSessionId : null,
    inheritedEventIds: Object.freeze(resumed ? [...lease!.archive.inheritedEventIds] : []),
    usageScope: resumed ? lease!.archive.usageScope : 'current_turn', assertCurrent });
}
