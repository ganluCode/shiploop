/**
 * F-003 Task scope: bounded command/transaction ports; no real SQLite race claims.
 * Phase must retain the real regressions in test/modules/commands/command-settings.test.ts,
 * test/modules/configuration/configuration-service.test.ts and test/helpers/settings-race-child.ts.
 * Required Phase additions (not_run here): two-client revision barrier; global/project
 * interleaving; configuration/event/receipt faults with reopen; lost-response replay;
 * foreign object IDs with before/after rows of both projects. Host uses temporary dataRoot.
 */
import { describe, expect, it } from 'vitest';
import { mergeEffectiveSettings } from '../../../../packages/core/src/application/effective-settings.js';
import { validateSettingsPayload } from '../../../../packages/core/src/ports/settings-schema.js';
import { settingsChangeSummary, retainProjectSettingsSections } from '../../../../packages/core/src/ports/state-store.js';
import type { ProjectSettingsRecord, GlobalSettingsRecord } from '../../../../packages/core/src/ports/state-store.js';
import type { AtomicCommandStore, CommandTransaction } from '../../../../packages/core/src/ports/atomic-commands.js';
import type { CommandReceipt } from '../../../../packages/core/src/ports/commands.js';
import { createCommandService } from '../../../../packages/core/src/application/command-service.js';
import { createLocalOwnerPrincipal } from '../../../../packages/core/src/ports/authorization.js';
import { StorageError } from '../../../../packages/core/src/ports/errors.js';
import { randomUUID } from 'node:crypto';

// Transaction double: validates command decisions and write intent, not SQLite contention.
function commandFixture() {
  const projectId = randomUUID();
  let current: ProjectSettingsRecord | null = null;
  let global: GlobalSettingsRecord | null = null;
  let inTransaction = false;
  let failReceipt = false;
  let fault: 'configuration' | 'event' | undefined;
  let objectFailure: 'ownership' | 'not_found' | undefined;
  const receipts = new Map<string, CommandReceipt>();
  const events: unknown[] = [];
  const reads: string[] = [];
  const save = (input: unknown): ProjectSettingsRecord => {
    const valid = input as { payload: import('../../../../packages/core/src/ports/settings-schema.js').SettingsPayload };
    if (fault === 'configuration') throw new Error('configuration fault');
    current = { id: 'settings-row', projectId, schemaVersion: 2, revision: (current?.revision ?? 0) + 1,
      createdAtUtcMs: 0, updatedAtUtcMs: 0, payload: retainProjectSettingsSections(current?.payload, valid.payload) };
    if (fault === 'event') throw new Error('event fault');
    events.push(settingsChangeSummary(current.payload));
    return current;
  };
  const objectRead = (id: string) => {
    expect(inTransaction).toBe(true);
    reads.push(id);
    if (objectFailure) throw new StorageError(objectFailure, 'test.object', 'safe', { entity: { type: 'task' as const } });
  };
  const methods: Partial<CommandTransaction> = {
    findReceipt: (_principal, id) => receipts.get(id),
    getProject: () => ({ id: projectId, displayName: 'test', description: null, status: 'active', labels: [], repositoryBindingId: null,
      revision: 1, createdAtUtcMs: 0, updatedAtUtcMs: 0 }),
    getGlobalSettingsOrNull: () => global,
    getProjectSettingsOrNull: () => current,
    getTask: (_p, id) => { objectRead(id); return { id, projectId, featureId: 'feature-1' } as ReturnType<CommandTransaction['getTask']>; },
    getFeaturePlan: (_p, id) => { objectRead(id); return { feature: { id, projectId, phaseId: 'phase-1' } } as ReturnType<CommandTransaction['getFeaturePlan']>; },
    getPhase: (_p, id) => { objectRead(id); return { id, projectId } as ReturnType<CommandTransaction['getPhase']>; },
    createProjectSettings: (_p, input) => save(input),
    updateProjectSettings: (_p, input) => save(input),
    saveReceipt: value => {
      if (failReceipt) throw new Error('receipt fault');
      const receipt = value as CommandReceipt;
      receipts.set(receipt.commandId, receipt);
    },
  };
  const tx = new Proxy(methods as CommandTransaction, { get(target, key) {
    if (!(key in target)) throw new Error(`unexpected transaction operation: ${String(key)}`);
    return Reflect.get(target, key);
  } });
  const atomic: AtomicCommandStore = {
    findReceipt: (_p, id) => receipts.get(id), getGlobalSettingsOrNull: () => global,
    getPlanningContextByCandidate: () => null, getExecutionStopOperation: () => undefined,
    transact: (_operation, submit) => {
      const before = current; const count = events.length; const prior = new Map(receipts);
      inTransaction = true;
      try { return submit(tx); } catch (error) {
        current = before; events.length = count; receipts.clear(); prior.forEach((value, key) => receipts.set(key, value)); throw error;
      } finally { inTransaction = false; }
    },
  };
  const catalog = { resolve: (runtimeId: string) => runtimeId === 'pi' ? { runtimeId: 'pi', providers: [{ providerId: 'p' }] } : undefined };
  const service = createCommandService({ atomicStore: atomic, capabilityCatalog: catalog, nowUtcMs: () => 1_900_000_000_000 });
  const owner = createLocalOwnerPrincipal();
  const envelope = (payload: unknown, expectedRevision?: number) => ({ schemaVersion: 5, commandId: randomUUID(),
    operation: expectedRevision === undefined ? 'settings.project.create' : 'settings.project.update', scope: { kind: 'project', projectId },
    issuedAt: new Date(1_900_000_000_000).toISOString(), payload, ...(expectedRevision === undefined ? {} : { expectedRevision }) });
  return { service, atomic, owner, envelope, events, reads, receipts, current: () => current,
    failReceipt: () => { failReceipt = true; }, failWrite: (kind: 'configuration' | 'event') => { fault = kind; },
    failObject: (kind: 'ownership' | 'not_found') => { objectFailure = kind; },
    driftGlobal: () => { global = { id: 'global', schemaVersion: 2, revision: 1, payload: { schemaVersion: 2 }, createdAtUtcMs: 0, updatedAtUtcMs: 0 }; },
  };
}

const context = { operation: 'p09.f11.t003', entity: { type: 'project_settings' as const, projectId: 'project-1' } };
const strategy = (model: string) => ({ runtime: 'pi', provider: 'p', model });

const projectPayload = {
  schemaVersion: 2,
  strategies: { defaultStrategy: strategy('project') },
  objectOverrides: {
    phase: { 'phase-1': { strategies: { defaultStrategy: strategy('phase') } } },
    feature: { 'feature-1': { strategies: { defaultStrategy: strategy('feature') } } },
    task: { 'task-1': { strategies: { defaultStrategy: strategy('task') } } },
  },
} as const;

describe('P09-11 F-003 controlled settings object overrides', () => {
  it('uses the registered project command and rechecks object ancestors inside its receipt transaction', async () => {
    const f = commandFixture();
    const request = f.envelope(projectPayload);
    const first = await f.service.submit(f.owner, request);
    expect(first.status).toBe('completed');
    expect(f.reads).toEqual(['phase-1', 'feature-1', 'phase-1', 'task-1', 'feature-1', 'phase-1']);
    expect(await f.service.submit(f.owner, request)).toEqual({ ...first, replayed: true });
    expect(f.current()?.revision).toBe(1);
    expect(f.events).toHaveLength(1);
    await expect(f.service.submit(f.owner, { ...request, payload: { schemaVersion: 2 } })).rejects.toMatchObject({ code: 'conflict', details: { reason: 'idempotency_key_reuse' } });
    const updated = await f.service.submit(f.owner, f.envelope({ schemaVersion: 2 }, 1));
    expect(updated).toMatchObject({ status: 'completed', result: { revision: 2, payload: { objectOverrides: projectPayload.objectOverrides } } });
    await f.service.submit(f.owner, f.envelope({ schemaVersion: 2, objectOverrides: { remove: { task: ['task-1'] } } }, 2));
    expect(f.current()?.payload.objectOverrides?.task).toEqual({});
    expect(f.current()?.revision).toBe(3);
  });

  it.each(['ownership', 'not_found'] as const)('maps %s object errors with no write intent', async kind => {
    const f = commandFixture(); f.failObject(kind);
    await expect(f.service.submit(f.owner, f.envelope(projectPayload))).rejects.toMatchObject({ code: kind === 'ownership' ? 'forbidden' : 'not_found' });
    expect(f.current()).toBeNull(); expect(f.events).toHaveLength(0); expect(f.receipts.size).toBe(0);
  });

  it('rejects stale CAS and global dependency drift without writing configuration', async () => {
    const f = commandFixture();
    await f.service.submit(f.owner, f.envelope(projectPayload));
    const stale = f.envelope({ schemaVersion: 2 }, 8);
    expect(await f.service.submit(f.owner, stale)).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
    expect(await f.service.submit(f.owner, stale)).toMatchObject({ status: 'rejected', replayed: true });
    expect(f.events).toHaveLength(1);
    const racing = createCommandService({ atomicStore: f.atomic, nowUtcMs: () => 1_900_000_000_000,
      capabilityCatalog: { resolve: runtimeId => { f.driftGlobal(); return { runtimeId, providers: [{ providerId: 'p' }] }; } } });
    expect(await racing.submit(f.owner, f.envelope(projectPayload, 1))).toMatchObject({ status: 'rejected', error: { details: { reason: 'stale_dependency' } } });
    expect(f.current()?.revision).toBe(1); expect(f.events).toHaveLength(1);
  });

  it('rolls back the bounded transaction double when receipt persistence fails', async () => {
    const f = commandFixture(); f.failReceipt();
    await expect(f.service.submit(f.owner, f.envelope(projectPayload))).rejects.toMatchObject({ code: 'internal' });
    expect(f.current()).toBeNull(); expect(f.events).toHaveLength(0); expect(f.receipts.size).toBe(0);
  });

  it.each(['configuration', 'event'] as const)('propagates %s faults and leaves no partial write intent in the bounded double', async kind => {
    const f = commandFixture(); f.failWrite(kind);
    await expect(f.service.submit(f.owner, f.envelope(projectPayload))).rejects.toMatchObject({ code: 'internal' });
    expect(f.current()).toBeNull(); expect(f.events).toHaveLength(0); expect(f.receipts.size).toBe(0);
  });

  it('checks capability and input before transaction object reads', async () => {
    const f = commandFixture();
    await expect(f.service.submit({ ...f.owner, capabilities: new Set() }, f.envelope(projectPayload))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(f.service.submit(f.owner, f.envelope({ schemaVersion: 2, objectOverrides: { task: { 'task-1': { apiKey: 'synthetic-secret' } } } }))).rejects.toMatchObject({ code: 'invalid_input' });
    expect(f.reads).toEqual([]); expect(f.events).toEqual([]);
  });
  it('validates and keeps object overrides in the project payload, with explicit removal', () => {
    const payload = validateSettingsPayload({
      ...projectPayload,
      objectOverrides: {
        ...projectPayload.objectOverrides,
        remove: { task: ['task-2'] },
      },
    }, context);
    expect(payload.objectOverrides?.task?.['task-1']?.strategies?.defaultStrategy?.model).toBe('task');
    expect(payload.objectOverrides?.remove).toEqual({ task: ['task-2'] });
    expect(settingsChangeSummary(payload).objectOverrides).toEqual(['feature:feature-1', 'phase:phase-1', 'task:task-1', 'task:task-2']);
    expect(JSON.stringify(settingsChangeSummary(payload))).not.toContain('project');
  });

  it('replaces complete entries and resolves parent inheritance after explicit removal', () => {
    const first = validateSettingsPayload(projectPayload, context);
    const replaced = retainProjectSettingsSections(first, validateSettingsPayload({ ...projectPayload, objectOverrides: {
      phase: { 'phase-1': { strategies: { defaultStrategy: strategy('phase-new') } } },
    } }, context));
    const removed = retainProjectSettingsSections(replaced, validateSettingsPayload({ ...replaced,
      objectOverrides: { remove: { phase: ['phase-1'] } },
    }, context));
    const effective = (payload: typeof replaced) => mergeEffectiveSettings({
      target: { projectId: 'project-1', phaseId: 'phase-1' },
      project: { scopeId: 'project-1', scopeRevision: 3, payload },
      ...(payload.objectOverrides?.phase?.['phase-1'] === undefined ? {} : {
        phase: { scopeId: 'phase-1', projectId: 'project-1', scopeRevision: 3,
          payload: { schemaVersion: 2, ...payload.objectOverrides.phase['phase-1'] } },
      }),
    });
    expect(effective(replaced).strategies.defaultStrategy?.strategy.model).toBe('phase-new');
    expect(effective(removed).strategies.defaultStrategy?.strategy.model).toBe('project');
    expect(removed.objectOverrides?.feature).toEqual(first.objectOverrides?.feature);
  });

  it('retains existing objects on legacy replacement and removes only explicitly named objects', async () => {
    const { retainProjectSettingsSections } = await import('../../../../packages/core/src/ports/state-store.js');
    const resourceProjectId = randomUUID();
    const previous = validateSettingsPayload({ ...projectPayload, projectResources: {
      schemaVersion: 1, projectId: resourceProjectId, resources: [],
    } }, { ...context, entity: { type: 'project_settings' as const, projectId: resourceProjectId } });
    const legacy = retainProjectSettingsSections(previous, { schemaVersion: 2 });
    expect(legacy.projectResources).toEqual(previous.projectResources);
    expect(legacy.objectOverrides).toEqual(previous.objectOverrides);
    const changed = retainProjectSettingsSections(previous, validateSettingsPayload({ schemaVersion: 2, objectOverrides: {
      phase: { 'phase-1': { harness: { runtime: 'pi' } } }, remove: { task: ['task-1'] },
    } }, context));
    expect(changed.objectOverrides?.phase?.['phase-1']).toEqual({ harness: { runtime: 'pi' } });
    expect(changed.objectOverrides?.feature).toEqual(previous.objectOverrides?.feature);
    expect(changed.objectOverrides?.task).toEqual({});
    expect(changed.objectOverrides?.remove).toBeUndefined();
  });

  it('projects the real settings event without configuration or credential reference values', async () => {
    const { mapStateEvent } = await import('../../../../packages/core/src/ports/events.js');
    const payload = validateSettingsPayload({ schemaVersion: 2, objectOverrides: { task: { 'task-1': {
      harness: { runtime: 'pi', credentialRef: 'credential://synthetic-private-reference', model: 'sensitive-model' },
    } } } }, context);
    const event = mapStateEvent({ id: randomUUID(), sequence: 1, eventType: 'settings.project_updated',
      aggregateType: 'project_settings', aggregateId: randomUUID(), aggregateRevision: 2,
      projectId: randomUUID(), payload: settingsChangeSummary(payload), occurredAtUtcMs: 1_900_000_000_000 });
    expect(JSON.stringify(event)).not.toMatch(/synthetic-private-reference|sensitive-model/);
    expect(event).toMatchObject({ payload: { objectOverrides: ['task:task-1'] } });
  });

  it('rejects global object overrides, contradictory operations and unbounded edits', () => {
    expect(() => validateSettingsPayload(projectPayload, { operation: 'test.global', entity: { type: 'global_settings' as const } })).toThrow();
    expect(() => validateSettingsPayload({ schemaVersion: 2, objectOverrides: { task: { 'task-1': {} }, remove: { task: ['task-1'] } } }, context)).toThrow();
    expect(() => validateSettingsPayload({ schemaVersion: 2, objectOverrides: { task: Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`t-${i}`, {}])) } }, context)).toThrow();
  });

  it('rejects null removal values and cross object identifiers before persistence', () => {
    expect(() => validateSettingsPayload({ schemaVersion: 2, objectOverrides: { task: { 'bad/id': null } } }, context)).toThrow();
    expect(() => validateSettingsPayload({ schemaVersion: 2, objectOverrides: { remove: { phase: [''] } } }, context)).toThrow();
  });
});
