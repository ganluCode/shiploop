import { expect, it } from 'vitest';
import { resilienceScenarios, validateResilienceScenario } from '../../helpers/p09-2/resilience-plan.ts';
import { assertReplay, assertIsolation, assessResilience, assertCleanup, assertProcessCapture, decodeReplayNodes } from '../../helpers/p09-2/resilience-evidence.ts';
import { readFileSync } from 'node:fs';
import { projectRunObservation, runObservationLogFields } from '../../../packages/core/src/application/run-observation.ts';

it('[case:plans] keeps every fault/restart/recovery/concurrency window explicit and bounded', () => {
  expect(new Set(resilienceScenarios.map(s => s.id)).size).toBe(resilienceScenarios.length);
  for (const group of ['fault', 'restart', 'recovery', 'concurrency']) {
    expect(resilienceScenarios.some(s => s.group === group)).toBe(true);
  }
  for (const s of resilienceScenarios) {
    expect(validateResilienceScenario(s.id)).toBe(s);
    expect(s.modelCalls).toBe(0); expect(s.timeoutMs).toBeLessThanOrEqual(180_000);
  }
  expect(() => validateResilienceScenario('unknown')).toThrow();
  expect(resilienceScenarios.filter(s => s.group === 'concurrency').map(s => [s.boundary, s.scheduling])).toEqual([
    ['independent-tasks', 'serial-tasks'], ['feature-runs', 'parallel-features'], ['feature-failure', 'parallel-features'],
  ]);
  expect(resilienceScenarios.filter(s => s.group === 'restart').map(s => s.boundary)).toEqual([
    'before-node', 'before-cursor', 'notification-receipt',
  ]);
  expect(resilienceScenarios.filter(s => s.group === 'fault').map(s => s.boundary)).toEqual([
    'none', 'node-write', 'serialization', 'cursor', 'close', 'recorder-required',
  ]);
});


it('[case:source-shape] reads actual production source fields and excludes Host hooks from same-source replay', () => {
  const input = projectRunObservation({ schemaVersion: 1, node: 'session.finished', occurredAt: '2026-11-28T00:00:00.000Z',
    status: 'succeeded', ...owner, source: { kind: 'state_event', streamId: 'stream', eventId: 'event-17', sequence: 17 } });
  expect(input.ok).toBe(true); if (!input.ok) throw Error('projection_failed');
  const fields = runObservationLogFields(input.event)!;
  expect(decodeReplayNodes([fields])).toEqual([{ ...node, eventId: input.event.eventId, sourceId: 'event-17' }]);
  expect(decodeReplayNodes([{ ...fields, facts: { result: { observationSourceKind: 'host_hook' } } }])).toEqual([]);
  expect(() => decodeReplayNodes([{ ...fields, sequence: undefined }])).toThrow();
});

it('[case:process-proof] rejects missing Host exits and live descendants even with successful cleanup labels', () => {
  const process = { processTrees: [{ stopped: true, snapshot: { rootPid: 21, scanConfirmed: true, identities: [{ pid: 21, alive: false }] } }],
    processes: [{ type: 'child.ready', fields: { pid: 21 } }, { type: 'child.exit', fields: { pid: 21 } }],
    exits: [{ label: 'host', exit: { code: 0, signal: null } }] };
  expect(() => assertProcessCapture(process)).not.toThrow();
  expect(() => assertProcessCapture({ ...process, processes: process.processes.slice(0, 1) })).toThrow();
  expect(() => assertProcessCapture({ ...process, processTrees: [{ stopped: true, snapshot: { rootPid: 21, scanConfirmed: true, identities: [{ pid: 21, alive: true }] } }] })).toThrow();
  expect(() => assertProcessCapture({ ...process, exits: [] })).toThrow();
});

it('[case:index-separation] retains every real scene as required integration, outside the Task-local scope', () => {
  const phase = JSON.parse(readFileSync('test/index/phases/P09/features/P09-2/f011-phase-integration.json', 'utf8'));
  const local = JSON.parse(readFileSync('test/index/phases/P09/features/P09-2/tasks/F-011.json', 'utf8'));
  expect(phase.projects[0].tests).toEqual(resilienceScenarios.map(s => ({
    file: `test/modules/diagnostics/p09-2-resilience-${s.id}-phase.test.ts`, all: true, level: 'integration',
  })));
  expect(local.projects[0].tests.every((t: { file: string }) => !t.file.endsWith('-phase.test.ts'))).toBe(true);
  for (const s of resilienceScenarios) {
    expect(readFileSync(`test/modules/diagnostics/p09-2-resilience-${s.id}-phase.test.ts`, 'utf8')).toContain(`runResilienceCase('${s.id}'`);
  }
});
const owner = { projectId: 'p', featureId: 'f', runId: 'r', taskId: 't', attemptId: 'a', sessionId: 's', executionVersion: 1 };
const { executionVersion, ...context } = owner;
const node = { eventId: 'logical-1', sequence: 17, sourceId: 'event-17', streamId: 'stream', ...context };
it('[case:replay] same-source replay keeps logical ID, watermark and historical owner, never the current Attempt', () => {
  expect(() => assertReplay([node], [{ ...node }])).not.toThrow();
  for (const change of [{ eventId: 'other' }, { streamId: 'other-root' }, { sequence: 18 }, { runId: 'new' }, { attemptId: 'new' }, { sessionId: 'new' }]) {
    expect(() => assertReplay([node], [{ ...node, ...change }])).toThrow();
  }
  expect(() => assertReplay([node], [])).toThrow();
});

it('[case:isolation] correlates every node with persisted ownership and rejects cross-run/late-result reassignment', () => {
  expect(() => assertIsolation([node], [owner])).not.toThrow();
  const other = { ...owner, runId: 'other', attemptId: 'new', sessionId: 'new', executionVersion: 2 };
  expect(() => assertIsolation([{ ...node, attemptId: other.attemptId }], [owner, other])).toThrow();
  expect(() => assertIsolation([{ ...node, sessionId: other.sessionId }], [owner, other])).toThrow();
  expect(() => assertIsolation([node], [])).toThrow();
});

it('[case:cleanup] requires actual exit plus descendant checks before removal; never treats timeout/missing capture as pass', () => {
  const cleanup = { exitObserved: true, processesStopped: true, resourcesRemoved: true, failures: [] };
  expect(() => assertCleanup(cleanup)).not.toThrow();
  for (const key of ['exitObserved', 'processesStopped', 'resourcesRemoved'] as const) {
    expect(() => assertCleanup({ ...cleanup, [key]: false })).toThrow();
  }
  expect(() => assertCleanup({ ...cleanup, failures: ['descendant_stop_unconfirmed'] })).toThrow();
  expect(assessResilience(null)).toBe('not_run');
  expect(assessResilience({ outcome: 'timeout' })).toBe('fail');
  expect(assessResilience({ outcome: 'passed' })).toBe('inconclusive');
  expect(assessResilience({ outcome: 'not_run' })).toBe('not_run');
});
