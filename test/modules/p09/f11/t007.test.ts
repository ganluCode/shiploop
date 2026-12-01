import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createExecutionInputPrepareService, submitExecutionInputPrepare, DEFAULT_EXECUTION_INPUT_CONTEXT_BUDGET } from '../../../../packages/core/src/application/execution-input-prepare.js';
import { createContextBuilder } from '../../../../packages/core/src/application/context-build.js';
import { testPromptTemplates } from '../../../helpers/prompt-templates.js';
import { resolveCurrentCheckPolicyDigest } from '../../../../packages/core/src/application/plan-approval-verification.js';
import { validatePublishArtifactInput } from '../../../../packages/core/src/application/artifact-publish.js';
import type { ArtifactRecord } from '../../../../packages/core/src/ports/artifact-store.js';
import type { CommandTransaction } from '../../../../packages/core/src/ports/atomic-commands.js';
import type { ExecutionInputPrepareEnvelope, ExecutionInputPrepareIdentity, ExecutionInputPrepareServiceDeps } from '../../../../packages/core/src/application/execution-input-prepare.js';
import { resolveTaskRuntimeStrategy, resolveTaskConfigurationSnapshot } from '../../../../packages/core/src/application/task-runtime-strategy.js';
import { assertTaskClaimConfiguration } from '../../../../packages/core/src/adapters/sqlite/task-claim-store.js';
import { validateAttemptInputSnapshot } from '../../../../packages/core/src/ports/attempt-store.js';
import { computeExecutionStrategyCopyDigest } from '../../../../packages/core/src/ports/execution-input-prepare.js';
import type { ExecutionInputPreparationView } from '../../../../packages/core/src/ports/execution-input-prepare.js';

const route = (model: string) => ({ runtime: 'pi', provider: 'p', model });
const task = { id: 't', projectId: 'p', featureId: 'f', complexity: 'low' as const,
  configSource: 'project_default', configSourceKey: 'defaultStrategy',
  executionConfig: { schemaVersion: 2, ...route('old'), maxCodeAttempts: 3, workTimeoutMs: 120000, toolTimeoutMs: 30000 } };
const feature = { id: 'f', projectId: 'p', phaseId: 'ph' };
type Mutable<T> = T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;
function settings(model = 'new'): Mutable<ExecutionInputPreparationView['settings']> {
  return { global: null, project: { scopeRevision: 1, payload: { schemaVersion: 2,
    strategies: { defaultStrategy: route('project') }, objectOverrides: {
      phase: { ph: { strategies: { defaultStrategy: route('phase') } } },
      feature: { f: { strategies: { defaultStrategy: route('feature') } } },
      task: { t: { strategies: { defaultStrategy: route(model) }, harness: { runtime: 'pi', codemode: false, locale: 'zh-CN', retry: { attempts: 1, backoffMs: 0 } } } },
    } } } };
}
// The optional trusted Feature association is supplied by production read views.
const resolve = (current: Parameters<typeof resolveTaskRuntimeStrategy>[0] = task, view: ExecutionInputPreparationView['settings'] = settings()) => resolveTaskRuntimeStrategy(current, view, feature);
const digest = (view: ExecutionInputPreparationView['settings']) => computeExecutionStrategyCopyDigest(resolve(task, view));

describe('F-007 Task boundary configuration', () => {
  it('selects the target object overrides and freezes a detached complete input', () => {
    const view = settings();
    const before = structuredClone(view);
    const frozen = resolve(task, view);
    expect(frozen.executionConfig.model).toBe('new');
    expect(frozen.executionConfig.harness).toMatchObject({ locale: 'zh-CN', codemode: false, retry: { attempts: 1, backoffMs: 0 } });
    expect(view).toEqual(before);
    view.project!.payload.objectOverrides!.task!.t.strategies!.defaultStrategy!.model = 'later';
    expect(frozen.executionConfig.model).toBe('new');
    expect(resolve(task, view).executionConfig.model).toBe('later');
  });
  it('replaces the entire default identity and fallback plan without borrowing old references', () => {
    const view = settings();
    view.project!.payload.objectOverrides!.task!.t = { strategies: { defaultStrategy: {
      runtime: 'codex_cli', provider: 'next-provider', model: 'next-model', credentialRef: 'credential://next',
      fallbacks: [{ runtime: 'claude_code', provider: 'backup', model: 'backup-model', credentialRef: 'credential://backup' }],
    } }, harness: { runtime: 'codex_cli', locale: 'en-US', retry: { attempts: 2, backoffMs: 10 } } };
    const selected = resolve(task, view);
    expect(selected.executionConfig).toMatchObject({ runtime: 'codex_cli', provider: 'next-provider', model: 'next-model',
      credentialRef: 'credential://next', fallbacks: [{ runtime: 'claude_code', provider: 'backup', model: 'backup-model', credentialRef: 'credential://backup' }],
      harness: { retry: { attempts: 2, backoffMs: 10 } } });
    expect(selected.executionConfig).not.toHaveProperty('endpointRef');
  });
  it('resolves deeply frozen inputs and rejects contradictory trusted ancestry', () => {
    function freeze(value: unknown): void {
      if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
    }
    const view = settings(); freeze(view);
    expect(resolve(task, view).executionConfig.model).toBe('new');
    expect(() => resolveTaskRuntimeStrategy(task, view, { ...feature, projectId: 'foreign' })).toThrow(/scope_identity_mismatch/);
  });
  it.each(['task_edit', 'user_override'])('keeps explicit %s identity across default updates', configSource => {
    expect(resolve({ ...task, configSource }).executionConfig.model).toBe('old');
    expect(resolveTaskConfigurationSnapshot({ ...task, configSource }, settings(), feature).sources.strategy)
      .toMatchObject({ scopeType: 'task', scopeId: 't', sourceKey: task.configSourceKey });
  });
  it('changes identity only for applicable configuration, including locale', () => {
    const view = settings();
    const original = digest(view);
    view.project!.scopeRevision++;
    view.project!.payload.objectOverrides!.task = { ...view.project!.payload.objectOverrides!.task,
      other: { strategies: { defaultStrategy: route('unrelated') } } };
    expect(digest(view)).toBe(original);
    view.project!.payload.objectOverrides!.task!.t.harness = { runtime: 'pi', locale: 'en-US' };
    expect(digest(view)).not.toBe(original);
  });
  it('narrows current limits while never raising original authorized limits', () => {
    const view = settings();
    view.project!.payload.policies = { executionLimits: { maxCodeAttempts: 1, workTimeoutMs: 60000, toolTimeoutMs: 10000 } };
    expect(resolve(task, view).executionConfig).toMatchObject({ maxCodeAttempts: 1, workTimeoutMs: 60000, toolTimeoutMs: 10000 });
    view.project!.payload.policies = { executionLimits: { maxCodeAttempts: 9, workTimeoutMs: 240000, toolTimeoutMs: 60000 } };
    expect(resolve(task, view).executionConfig).toMatchObject({ maxCodeAttempts: 3, workTimeoutMs: 120000, toolTimeoutMs: 30000 });
  });
  it('honors implicit finite limits and clamps Harness timeout to authorized work time', () => {
    const view = settings();
    view.project!.payload.policies = { executionLimits: { maxCodeAttempts: 1, workTimeoutMs: 10000, toolTimeoutMs: 5000 } };
    const { maxCodeAttempts: _attempts, workTimeoutMs: _work, toolTimeoutMs: _tool, ...legacy } = task.executionConfig;
    expect(resolve({ ...task, executionConfig: legacy }, view).executionConfig).toMatchObject({ maxCodeAttempts: 1, workTimeoutMs: 10000, toolTimeoutMs: 5000 });
    view.project!.payload.objectOverrides!.task!.t.harness = { runtime: 'pi', timeoutMs: 240000 };
    expect(resolve(task, view).executionConfig.harness?.timeoutMs).toBe(10000);
  });
  it('does not expand an authorized command set or enable disabled codemode', () => {
    const current = { ...task, executionConfig: { ...task.executionConfig, harness: {
      runtime: 'pi', allowedCommands: ['read'], codemode: false } } };
    const view = settings();
    view.project!.payload.objectOverrides!.task!.t.harness = { runtime: 'pi', allowedCommands: ['read', 'write'], codemode: true };
    expect(() => resolve(current, view)).toThrow(/authorization/);
  });
  it('detaches frozen policy values and preserves them across retry reads', () => {
    const view = settings();
    view.project!.payload.policies = { piExecution: { codemode: false } };
    const snapshot = resolveTaskConfigurationSnapshot(task, view, feature);
    view.project!.payload.policies.piExecution = { codemode: true };
    expect(snapshot.payload.policies?.piExecution?.codemode).toBe(false);
    expect(resolveTaskConfigurationSnapshot(task, view, feature).digest).not.toBe(snapshot.digest);
  });
  it('persists applicable values and sources through the real Attempt validator', () => {
    const configuration = resolveTaskConfigurationSnapshot(task, settings(), feature);
    const hash = 'a'.repeat(64);
    const ref = { artifactId: 'artifact', version: 1, contentHash: hash, sizeBytes: 0,
      locator: 'execution-input-groups/t/snapshot', mediaType: 'application/json' };
    const input = { schemaVersion: 5, projectId: 'p', featureId: 'f', taskId: 't',
      strategyBinding: 'task_start', selectedStrategy: route('new'), configuration,
      group: { snapshot: ref, manifest: ref, prompt: ref }, requiredInputs: [],
      digests: { snapshotDigest: hash, manifestDigest: hash, promptDigest: hash, strategyCopyDigest: hash, permissionsDigest: hash },
      approval: { planDigest: hash, checkPolicyDigest: hash, decisionId: null, featureRevision: 1 },
      taskRevision: 1, promptBytes: 0, tokenEstimate: { value: 0, kind: 'estimation', method: 'bytes' }, preparedAtUtcMs: 1 };
    expect(validateAttemptInputSnapshot(input)).toMatchObject({ configuration });
    expect(configuration.sources.strategy).toMatchObject({ scopeType: 'task', scopeId: 't', sourceKey: 'defaultStrategy' });
    const changed = structuredClone(input);
    changed.configuration = { ...changed.configuration, payload: { ...changed.configuration.payload, harness: { runtime: 'pi', locale: 'en-US' } } };
    expect(() => validateAttemptInputSnapshot(changed)).toThrow(/digest/);
    const { configuration: _configuration, ...legacy } = input;
    expect(validateAttemptInputSnapshot(legacy)).not.toHaveProperty('configuration');
  });
  it('restores the immediate ancestor when a target override is removed', () => {
    const view = settings();
    delete view.project!.payload.objectOverrides!.task;
    expect(resolve(task, view).executionConfig.model).toBe('feature');
    delete view.project!.payload.objectOverrides!.feature;
    expect(resolve(task, view).executionConfig.model).toBe('phase');
  });
});

function port<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods, { get(target, key, receiver) {
    if (!(key in target)) throw new Error(`Unexpected port access: ${String(key)}`);
    return Reflect.get(target, key, receiver);
  } }) as T;
}
/** Bounded ports; no SQLite, Git, Host or process runs here. */
function preparationHarness() {
  const hash = 'a'.repeat(64);
  const current: Mutable<ExecutionInputPreparationView> = {
    feature: { ...feature, title: 'Feature', description: null, labels: [], status: 'ready', deliveryStatus: 'not_requested',
      planStatus: 'approved', planDigest: hash, sourceRefs: [], revision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 },
    tasks: [{ ...task, title: 'Task', description: null, labels: [], status: 'pending', acceptance: { criteria: ['criterion'] },
      requirementsRefs: [], revision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 }],
    dependencies: [], approvals: [], settings: settings(),
  };
  current.approvals.push({ id: 'approval', projectId: 'p', subjectType: 'feature_plan', subjectId: 'f', subjectDigest: hash,
    checkPolicyDigest: resolveCurrentCheckPolicyDigest(current.settings.global, current.settings.project), status: 'approved',
    decisionActor: 'owner', reason: null, decidedAtUtcMs: 1, revision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 });
  let grants: string[] = [];
  let duringCapture = () => {};
  const bodies = new Map<string, { artifact: ArtifactRecord; content: Buffer }>();
  const service = createExecutionInputPrepareService({
    views: { readExecutionInputPreparationView: () => current },
    permissions: () => ({ grants }), limits: { maxRequiredItems: 8 }, nowMs: () => 1,
    inputs: port<ExecutionInputPrepareServiceDeps['inputs']>({ captureRequiredInputs: async () => {
      duringCapture();
      return { projectId: 'p', taskId: 't', refs: [], totalBytes: 0, capturedAtUtcMs: 1 };
    } }),
    builder: createContextBuilder({ promptTemplates: testPromptTemplates, budget: DEFAULT_EXECUTION_INPUT_CONTEXT_BUDGET }),
    publisher: { async publishArtifact(value) {
      const input = validatePublishArtifactInput(value, 'unit.publish');
      const chunks: Buffer[] = [];
      for await (const chunk of input.content) chunks.push(Buffer.from(chunk));
      const content = Buffer.concat(chunks);
      const artifact: ArtifactRecord = { id: `artifact-${bodies.size}`, projectId: 'p', kind: input.kind,
        mediaType: input.mediaType, status: 'ready', expectedHash: input.expectedHash,
        contentHash: createHash('sha256').update(content).digest('hex'), sizeBytes: content.length, locator: input.locator,
        version: 1, failureReason: null, revision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 };
      bodies.set(artifact.id, { artifact, content });
      return { artifact, finalRelativePath: input.locator };
    } },
    verifier: port<ExecutionInputPrepareServiceDeps['verifier']>({ async readVerifiedContent(projectId: string, artifactId: string) {
      const value = bodies.get(artifactId)!;
      return { projectId, artifactId, content: value.content, contentHash: value.artifact.contentHash!,
        sizeBytes: value.content.length, locator: value.artifact.locator, relativePath: value.artifact.locator };
    } }),
  });
  const receipt = vi.fn();
  const event = vi.fn();
  const transaction = port<CommandTransaction>({
    getProject: vi.fn(),
    getFeaturePlan: () => ({ feature: current.feature, tasks: current.tasks, dependencies: current.dependencies }),
    listPlanApprovals: () => current.approvals,
    getGlobalSettingsOrNull: () => null,
    getProjectSettingsOrNull: () => ({ id: 'settings', schemaVersion: 2, projectId: 'p', revision: current.settings.project!.scopeRevision,
      payload: current.settings.project!.payload, createdAtUtcMs: 1, updatedAtUtcMs: 1 }),
    getArtifactInputRef: (_projectId, id) => {
      const a = bodies.get(id)!.artifact;
      return { projectId: 'p', artifactId: id, version: 1, kind: a.kind, contentHash: a.contentHash!,
        sizeBytes: a.sizeBytes!, locator: a.locator, mediaType: a.mediaType };
    }, saveReceipt: receipt, appendPlanEvent: event,
  });
  const identity: ExecutionInputPrepareIdentity = { principalId: 'owner', commandId: '00000000-0000-4000-8000-000000000001', operation: 'execution.input.prepare',
    scope: { kind: 'project', projectId: 'p' }, requestDigest: hash, issuedAt: new Date(1).toISOString(), completedAt: new Date(1).toISOString() };
  const envelope = { scope: identity.scope, payload: { featureId: 'f', taskId: 't' } } as ExecutionInputPrepareEnvelope;
  return { current, bodies, event, receipt,
    prepare: () => service.prepareExecutionInput('p', { featureId: 'f', taskId: 't', items: [] }),
    submit: (prepared: Awaited<ReturnType<typeof service.prepareExecutionInput>>) => submitExecutionInputPrepare(identity, envelope, transaction, prepared, service),
    duringCapture: (run: () => void) => { duringCapture = run; },
    changePermissions: () => { grants = ['changed']; },
  };
}

describe('F-007 real preparation and final transaction boundary with controlled ports', () => {
  it('captures one immutable configuration before capture yields and rejects stale related inputs', async () => {
    const h = preparationHarness();
    h.duringCapture(() => { h.current.settings = settings('later'); });
    const prepared = await h.prepare();
    expect(prepared.selectedStrategy?.model).toBe('new');
    const body = JSON.parse(h.bodies.get(prepared.group.snapshot.artifactId)!.content.toString());
    expect(body.task.executionConfig.model).toBe('new');
    expect(body.locale).toBe('zh-CN');
    expect(h.submit(prepared)).toMatchObject({ status: 'rejected', error: { details: { reason: 'task_strategy_changed' } } });
    expect(h.event).not.toHaveBeenCalled();
    expect(h.receipt).toHaveBeenCalledTimes(1);
  });
  it.each(['model', 'permissions-policy', 'unrelated', 'limit'])('uses the real claim configuration gate with a bounded claim port: %s', async change => {
    const h = preparationHarness();
    const prepared = await h.prepare();
    const start = vi.fn();
    const claim = () => {
      assertTaskClaimConfiguration(h.current.tasks[0]!, h.current.settings, h.current.feature, prepared, change === 'limit' ? 1 : 0);
      start(structuredClone(prepared));
    };
    if (change === 'model') h.current.settings = settings('later');
    if (change === 'permissions-policy') h.current.settings.project!.payload.policies = { piExecution: { codemode: true } };
    if (change === 'limit') h.current.settings.project!.payload.policies = { executionLimits: { maxCodeAttempts: 1 } };
    if (change === 'unrelated') {
      h.current.settings.project!.scopeRevision++;
      h.current.tasks[0]!.labels = ['new'];
      claim();
      expect(start).toHaveBeenCalledOnce();
      h.current.settings = settings('later');
      expect(start.mock.calls[0]![0]).toEqual(prepared);
    } else {
      expect(claim).toThrow();
      expect(start).not.toHaveBeenCalled();
    }
  });
  it.each(['unrelated', 'permissions', 'source'])('rechecks %s changes without launching an Attempt', async change => {
    const h = preparationHarness();
    const prepared = await h.prepare();
    if (change === 'permissions') h.changePermissions();
    if (change === 'source') {
      const overrides = h.current.settings.project!.payload.objectOverrides!;
      overrides.feature!.f = overrides.task!.t;
      delete overrides.task!.t;
    }
    if (change === 'unrelated') {
      h.current.settings.project!.scopeRevision++;
      h.current.tasks[0]!.labels = ['new-label'];
      h.current.tasks[0]!.revision++;
      h.current.settings.project!.payload.objectOverrides!.task!.other = { strategies: { defaultStrategy: route('other') } };
    }
    expect(h.submit(prepared).status).toBe(change === 'unrelated' ? 'completed' : 'rejected');
    expect(h.event).toHaveBeenCalledTimes(change === 'unrelated' ? 1 : 0);
  });
});
