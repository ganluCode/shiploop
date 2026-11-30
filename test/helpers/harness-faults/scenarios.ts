import { isDeepStrictEqual } from 'node:util';

/** Pure scenario/evidence contract. Importing this module never opens real resources. */
export interface FaultScenario { id: string; group: 'delivery' | 'fencing' | 'unknown-stop'; barriers: readonly string[];
  components: readonly string[]; fixtures: readonly string[]; success: readonly string[]; failure: readonly string[]; cleanup: readonly string[] }
const fixtures = ['test/helpers/p03-6/stopping-fixture.ts', 'test/helpers/p03-6/input-binding-fixture.ts',
  'test/helpers/process-matrix.ts'];
const cleanup = ['preserve-evidence', 'independent-stop', 'close-client', 'close-host', 'close-database', 'verify-owned-processes'];
const define = (id: string, group: FaultScenario['group'], barriers: string[], success: string[], failure: string[]): FaultScenario =>
  Object.freeze({ id, group, barriers: Object.freeze(barriers), success: Object.freeze(success), failure: Object.freeze(failure),
    fixtures: Object.freeze(fixtures), cleanup: Object.freeze(cleanup),
    components: Object.freeze(['Harness', 'ExecutionService', 'Recorder', 'SQLite', 'CommandProcessPort', 'HostClient', 'Git']) });
export const FAULT_SCENARIOS: readonly FaultScenario[] = Object.freeze([
  define('duplicate-start-send', 'delivery', ['start-entered/replay-entered', 'send-entered/replay-send'],
    ['one-process', 'one-input', 'one-reservation', 'one-session', 'one-settlement'], ['duplicate-side-effect', 'duplicate-charge']),
  define('cancel-complete', 'delivery', ['cancel-entered/result-ready'], ['one-settlement', 'known-usage-retained'], ['result-overwritten', 'duplicate-input']),
  define('late-generation', 'fencing', ['old-event-held/fence-committed', 'old-result-held/fence-committed'],
    ['late-facts-rejected', 'current-state-unchanged'], ['stale-settlement', 'released-quarantine']),
  define('host-restart', 'fencing', ['writers-stopped/host-reopened'], ['durable-budget-retained', 'no-prompt-replay'], ['memory-cache-dependency', 'budget-reset']),
  ...['result-first', 'nonzero-exit', 'timeout', 'runner-crash', 'control-loss'].map(id => define(id, 'unknown-stop',
    ['child-writing/fault-triggered', 'quarantine-committed/independent-stop'],
    ['partial-records-retained', 'quarantine-retained', 'successor-blocked'], ['cancel-as-stop-proof', 'writer-after-release'])),
]);
export function initialFaultReport(id: string) {
  if (!FAULT_SCENARIOS.some(s => s.id === id)) throw new Error('unknown_scenario');
  return { id, status: 'not_run' as 'not_run' | 'passed' | 'failed', evidence: [] as unknown[], cleanup: 'not_run' as 'not_run' | 'confirmed' | 'unknown' };
}

/** Named rendezvous with explicit release and a bounded lifetime, not a business lock. */
export function createFaultBarrier(names: readonly string[], timeoutMs: number) {
  if (!names.length || new Set(names).size !== names.length || names.some(n => !n)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('invalid_barrier');
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  let releaseResolve!: () => void, releaseReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const released = new Promise<void>((resolve, reject) => { releaseResolve = resolve; releaseReject = reject; });
  // Ownership stays here even if a failed scenario never reaches its wait.
  void ready.catch(() => {}); void released.catch(() => {});
  const arrived = new Set<string>(); let ended = false;
  const fail = (reason: string) => {
    if (ended) return; ended = true; clearTimeout(timer);
    const error = new Error(reason); readyReject(error); releaseReject(error);
  };
  const timer = setTimeout(() => fail('barrier_timeout'), timeoutMs);
  return { ready,
    arrive(name: string): Promise<void> {
      if (!names.includes(name)) throw new Error('unknown_participant');
      if (arrived.has(name)) throw new Error('duplicate_participant');
      if (ended) throw new Error('barrier_closed');
      arrived.add(name); if (arrived.size === names.length) readyResolve();
      return released;
    },
    release() {
      if (ended) return;
      if (arrived.size !== names.length) throw new Error('participants_missing');
      ended = true; clearTimeout(timer); releaseResolve();
    },
    dispose() { fail('barrier_disposed'); },
  };
}
function requireFact(ok: boolean, reason: string): void { if (!ok) throw new Error(reason); }
export interface DeliveryFacts { processStarts: number; inputDeliveries: number; fileDeliveries: number;
  runtimeStartsBefore: number; runtimeStartsAfter: number; reservations: number; sessions: number; settlements: number;
  usageBefore: number | null; usageAfter: number | null }
export function assertSingleDelivery(f: DeliveryFacts): void {
  for (const key of ['processStarts', 'inputDeliveries', 'fileDeliveries', 'reservations', 'sessions', 'settlements'] as const)
    requireFact(f[key] === 1, `duplicate_or_missing_${key}`);
  requireFact(Number.isSafeInteger(f.runtimeStartsBefore) && f.runtimeStartsBefore >= 0
    && f.runtimeStartsAfter === f.runtimeStartsBefore + 1, 'runtime_budget_changed');
  requireFact(f.usageBefore === f.usageAfter, 'usage_double_accounted');
}
export interface FencedSnapshot { taskVersion: number; attempt: string; task: string; sessions: number; settlements: number;
  runtimeStarts: number; leases: readonly string[]; passedTasks: readonly string[] }
export function assertFenced(old: number, before: FencedSnapshot, after: FencedSnapshot): void {
  requireFact(before.taskVersion > old, 'generation_not_fenced');
  requireFact(isDeepStrictEqual(before, after), 'stale_facts_changed_state');
}
export interface UnknownStopFacts { confirmed: boolean; writerBefore: number; writerAfter: number; leases: readonly string[];
  attemptsBefore: number; attemptsAfter: number; startsBefore: number; startsAfter: number }
export function assertUnknownStop(f: UnknownStopFacts): void {
  requireFact(f.confirmed === false, 'stop_must_remain_unknown');
  requireFact(f.writerBefore >= 0 && f.writerAfter >= f.writerBefore, 'writer_evidence_lost');
  requireFact(f.leases.length > 0 && f.leases.every(state => state === 'quarantined'), 'quarantine_missing');
  requireFact(f.attemptsBefore === f.attemptsAfter && f.startsBefore === f.startsAfter, 'successor_or_budget_changed');
}
export interface CleanupFacts { independentlyConfirmed: boolean; groupMembers: readonly number[]; writerBefore: number;
  writerAfter: number; hostClosed: boolean; databaseClosed: boolean; clientClosed: boolean }
export function assertCleanup(f: CleanupFacts): void {
  requireFact(f.independentlyConfirmed === true && f.groupMembers.length === 0, 'process_cleanup_unconfirmed');
  requireFact(f.writerBefore >= 0 && f.writerBefore === f.writerAfter, 'writer_not_stopped');
  requireFact(f.hostClosed && f.databaseClosed && f.clientClosed, 'resource_not_closed');
}
