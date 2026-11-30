import { readFileSync, existsSync } from 'node:fs';
import { validateManifest } from '../../../helpers/harness-claude-f011/cli.mjs';
import { runFaultProtocol } from '../../../helpers/harness-claude-f011/protocol.mjs';
import { createClaudeFaultBarrier } from '../../../helpers/harness-claude-f011/scenarios.ts';
import { describe, expect, it } from 'vitest';
import { CLAUDE_FAULT_SCENARIOS, assertReplay, assertFault, assertIsolation, assertRecovery, initialClaudeFaultMatrix } from '../../../helpers/harness-claude-f011/scenarios.ts';

const identity = { launchId: 'launch', pid: 42, processGroupId: 42, startTime: 'time' };
const snapshot = { sessions: 1, starts: 1, reservations: 1, settlements: 1, usage: 7, launches: [identity] };
const refs = { sqlite: { ref: 'state.sqlite', sha256: 'a'.repeat(64) }, processes: { ref: 'processes.json', sha256: 'b'.repeat(64) }, markers: { ref: 'launches.jsonl', sha256: 'c'.repeat(64) } };
const isolation = { ...refs, stopConfirmed: false, liveTool: identity, occupied: 3, quarantined: 3, replacementBlocked: true, workspaceExists: true, recoveryControl: 'startup-reconciliation' };

describe('P09-10 F-011 Phase fault script and evidence contracts (no real resources)', () => {
  it('registers bounded replay, stop, hooks/security and recovery groups with all Node dimensions not_run', () => {
    expect(new Set(CLAUDE_FAULT_SCENARIOS.map(s => s.group))).toEqual(new Set(['replay', 'stop', 'hooks-security', 'recovery']));
    expect(CLAUDE_FAULT_SCENARIOS.map(s => s.id)).toEqual(expect.arrayContaining([
      'replay-starting', 'replay-ended', 'receipt-lost', 'host-restart', 'digest-conflict',
      'timeout', 'duplicate-cancel', 'nonzero-exit', 'cli-crash', 'hook-disconnected', 'hook-malformed', 'output-truncated',
      'result-tool-alive', 'identity-probe-failed', 'resource-verification-failed',
      'workspace-binding-drift', 'permission-revoked', 'lease-lost', 'source-edit', 'late-generation',
      'new', 'authorized-new-fallback', 'required-unavailable', 'bad-archive', 'old-writer', 'unknown-stop', 'fake-authorized-resume',
    ]));
    for (const s of CLAUDE_FAULT_SCENARIOS) {
      expect(s.budgetMs).toBeGreaterThan(0); expect(s.budgetMs).toBeLessThanOrEqual(120000);
      expect(s.barrier).toBeTruthy(); expect(s.phaseStatus).toBe('not_run');
    }
    const matrix = initialClaudeFaultMatrix();
    expect(matrix).toHaveLength(CLAUDE_FAULT_SCENARIOS.length * 3);
    for (const row of matrix) expect(row).toMatchObject({ status: 'not_run', cleanup: 'not_run', platform: 'darwin' });
  });

  it('rejects in-memory-only replay, duplicate starts/accounting and changed process identities', () => {
    const facts = { ...refs, before: snapshot, after: structuredClone(snapshot), receiptSame: true, conflict: false };
    expect(() => assertReplay(facts)).not.toThrow();
    for (const field of ['sessions', 'starts', 'reservations', 'settlements', 'usage']) {
      expect(() => assertReplay({ ...facts, after: { ...snapshot, [field]: 2 } })).toThrow('replay_changed_persistent_facts');
    }
    expect(() => assertReplay({ ...facts, after: { ...snapshot, launches: [{ ...identity, startTime: 'reused' }] } })).toThrow();
    expect(() => assertReplay({ ...facts, sqlite: undefined })).toThrow('persistent_evidence_missing');
    expect(() => assertReplay({ ...facts, receiptSame: false })).toThrow('receipt_changed');
  });

  it('requires original failure, known usage, watermark, workspace and independent stop facts', () => {
    const facts = { ...refs, expectedReason: 'tool_timeout', reason: 'tool_timeout', usage: { inputTokens: 5, outputTokens: 2 }, watermark: 3,
      workspaceExists: true, stopConfirmed: false, cancelAccepted: true, terminal: 'timed_out' };
    expect(() => assertFault(facts)).not.toThrow();
    expect(() => assertFault({ ...facts, reason: 'cancelled' })).toThrow('fault_reason_lost');
    expect(() => assertFault({ ...facts, usage: null })).toThrow('known_usage_lost');
    expect(() => assertFault({ ...facts, watermark: 0 })).toThrow('watermark_lost');
    expect(() => assertFault({ ...facts, workspaceExists: false })).toThrow('workspace_lost');
    expect(() => assertFault({ ...facts, terminal: 'completed' })).toThrow('false_completion');
  });

  it('does not accept CLI exit/cancel accepted as stop; requires durable quarantine and blocked successor', () => {
    expect(() => assertIsolation(isolation)).not.toThrow();
    for (const patch of [{ stopConfirmed: true }, { liveTool: null }, { occupied: 0 }, { quarantined: 0 }, { replacementBlocked: false }, { recoveryControl: 'sql-update' }]) {
      expect(() => assertIsolation({ ...isolation, ...patch })).toThrow();
    }
  });

  it('holds preparation and the actual running tool before triggering a fault; result alone cannot stop the tool', async () => {
    const barrier = createClaudeFaultBarrier(['driver', 'tool'], 1000);
    const trace: string[] = [];
    const records: unknown[] = [];
    const io = {
      emit: (record: unknown) => records.push(record),
      barrier: async (name: string) => { trace.push(name); },
      hook: async () => { trace.push('hook'); return 'allow'; },
      startTool: async () => { trace.push('spawn-tool'); const wait = barrier.arrive('tool'); void wait.catch(() => {}); },
      waitTool: async () => { trace.push('wait-tool'); },
      fault: async (name: string) => { trace.push(`fault:${name}`); },
      nativeSessionId: 'native',
    };
    try {
      const running = runFaultProtocol('result-tool-alive', io);
      void running.catch(() => {});
      const wait = barrier.arrive('driver'); await barrier.ready;
      expect(trace).toContain('spawn-tool'); barrier.release(); await wait; await running;
      expect(trace).toEqual(['prepared', 'hook', 'spawn-tool', 'tool-running', 'trigger', 'fault:result-tool-alive']);
      expect(records).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'result' })]));
      expect(trace).not.toContain('wait-tool');
    } finally { barrier.dispose(); }
  });

  it.each(['timeout', 'duplicate-cancel', 'nonzero-exit', 'cli-crash', 'hook-disconnected', 'hook-malformed', 'output-truncated'])('places %s after running-tool rendezvous', async scenario => {
    const trace: string[] = [];
    await runFaultProtocol(scenario, {
      nativeSessionId: 'native', emit: () => {}, barrier: async (name: string) => { trace.push(name); },
      hook: async () => 'allow', startTool: async () => { trace.push('spawn'); }, waitTool: async () => {},
      fault: async (name: string) => { trace.push(`fault:${name}`); },
    });
    expect(trace.indexOf('spawn')).toBeLessThan(trace.indexOf('tool-running'));
    expect(trace.indexOf('tool-running')).toBeLessThan(trace.indexOf(`fault:${scenario}`));
  });

  it('denied hook never starts a tool, while source edits still allow it', async () => {
    const trace: string[] = [];
    const io = { nativeSessionId: 'native', emit: () => {}, barrier: async () => {},
      hook: async () => 'deny', startTool: async () => { trace.push('spawn'); }, waitTool: async () => {}, fault: async () => {} };
    await runFaultProtocol('permission-revoked', io); expect(trace).toEqual([]);
    await runFaultProtocol('source-edit', { ...io, hook: async () => 'allow' }); expect(trace).toEqual(['spawn']);
  });

  it('validates bounded manifest paths and exact fault modes before CLI I/O', () => {
    const manifest = { protocol: 'claude-fake-v1', root: '/tmp/work/.fault', cwd: '/tmp/work', budgetMs: 1000,
      hookPort: 12345, hookToken: 'a'.repeat(64), scenario: 'timeout', nativeSessionId: 'native',
      promptPath: '/tmp/work/.fault/prompt', projectRulesPath: '/tmp/work/AGENTS.md' };
    expect(validateManifest(manifest)).toEqual(manifest);
    for (const patch of [{ scenario: 'unknown-mode' }, { root: '/tmp/other-root' }, { budgetMs: Infinity }, { budgetMs: 60001 },
      { hookPort: 0 }, { hookToken: 'secret' }, { promptPath: '/tmp/work/../outside' }, { nativeSessionId: '' }]) {
      expect(() => validateManifest({ ...manifest, ...patch })).toThrow();
    }
  });

  it('keeps the local and Phase indexes separate and registers existing base regression assets', () => {
    const readIndex = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
    const base = 'test/index/phases/P09/features/P09-10/';
    const local = readIndex(base + 'tasks/F-011.json');
    const phase = readIndex(base + 'f011-phase-integration.json');
    expect(local.projects[0].tests).toEqual([{ file: 'test/modules/p09/f10/t011.test.ts', all: true, level: 'unit' }]);
    expect(phase.phase_status).toBe('not_run');
    expect(phase.delivery_status).toBe('incomplete');
    for (const test of phase.projects[0].tests) { expect(test.level).toBe('integration'); expect(existsSync(test.file)).toBe(true); }
    for (const path of phase.required_base_regressions) expect(existsSync(path)).toBe(true);
  });

  it('requires authorized recovery, no historical charges and zero launches on denial', () => {
    const facts = { ...refs, decision: 'rejected', authorized: false, starts: 0, historyEventsAdded: 0, historyUsageAdded: 0, nativeClaudeVerified: false };
    expect(() => assertRecovery(facts)).not.toThrow();
    expect(() => assertRecovery({ ...facts, starts: 1 })).toThrow('rejected_recovery_launched');
    expect(() => assertRecovery({ ...facts, decision: 'resumed', starts: 1 })).toThrow('recovery_not_authorized');
    expect(() => assertRecovery({ ...facts, historyUsageAdded: 7 })).toThrow('history_double_accounted');
    expect(() => assertRecovery({ ...facts, nativeClaudeVerified: true })).toThrow('fake_is_not_native_evidence');
  });
});
