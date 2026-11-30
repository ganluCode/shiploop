import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as core from '../../../../packages/core/src/index.ts';
import * as testing from '../../../../packages/core/src/adapters/testing.ts';
import * as piWorkRuntime from '../../../../packages/host/src/runtime/pi-work-runtime.ts';
import { createPiRuntimeDescriptor } from '../../../../packages/host/src/runtime/pi-adapter.ts';
import {
  F012_DOC_PATH,
  F012_EVIDENCE_PATH,
  F012_F008_PHASE_INDEX_PATH,
  F012_F010_PHASE_INDEX_PATH,
  F012_F011_PHASE_INDEX_PATH,
  F012_FEATURE_INDEX_PATH,
  F012_FIXTURE_PATHS,
  F012_LAYERS,
  F012_PHASE_SCENARIOS,
  F012_REQUIRED_DOC_TOKENS,
  F012_REQUIRED_TEST_PATHS,
  F012_REQUIREMENTS_SHA256,
  F012_TASK_INDEX_PATH,
  F012_EVIDENCE_SURFACES,
} from '../../../helpers/harness-f012/matrix.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const TASK_FILES = ['F-001', 'F-002', 'F-003', 'F-004', 'F-005', 'F-006', 'F-007', 'F-008', 'F-009', 'F-010', 'F-011', 'F-012'];

interface FeatureIndex {
  readonly schema_version: number;
  readonly kind: string;
  readonly scope: string;
  readonly tasks: readonly { readonly task_id: string; readonly index: string }[];
}
interface TaskIndex {
  readonly schema_version: number;
  readonly task_id: string;
  readonly projects: readonly { readonly id: string; readonly tests: readonly { readonly file: string; readonly all?: boolean; readonly level?: string }[] }[];
}
interface PhaseIndex {
  readonly schema_version: number;
  readonly task_id: string;
  readonly phase_status?: string;
  readonly projects: readonly { readonly id: string; readonly tests: readonly { readonly file: string; readonly all?: boolean; readonly level?: string }[] }[];
}
interface EvidenceIndex {
  readonly schemaVersion: number;
  readonly kind: string;
  readonly feature: string;
  readonly task: string;
  readonly requirements: { readonly artifactId: string; readonly sha256: string };
  readonly contract: Readonly<Record<string, number | string>>;
  readonly nodeMatrix: readonly {
    readonly version: string; readonly supported: string; readonly taskLocal: 'executed' | 'not_run';
    readonly featureGate: 'not_run'; readonly phaseMatrix: 'not_run'; readonly ci: 'not_run';
    readonly evidence: string;
  }[];
  readonly platformMatrix: readonly {
    readonly platform: string; readonly taskLocalDocCheck: 'executed'; readonly processCrossLayer: 'not_run';
    readonly phaseMatrix: 'not_run'; readonly ci: 'not_run';
  }[];
  readonly taskLocalCheck: {
    readonly command: string; readonly node: string; readonly status: 'executed'; readonly exitCode: number;
    readonly testCount: number; readonly baselineHead: string; readonly evidence: string;
  };
  readonly layers: readonly { readonly id: string; readonly status: 'executed' | 'not_run'; readonly scope: string; readonly evidence: string }[];
  readonly evidence: readonly { readonly path: string; readonly role: string; readonly sha256: string }[];
  readonly absentAssets: readonly { readonly path: string; readonly registeredBy: string; readonly reason: string }[];
}

function requiredText(path: string): string {
  const absolute = resolve(ROOT, path);
  expect(existsSync(absolute), path).toBe(true);
  return readFileSync(absolute, 'utf8');
}
function requiredJson<T>(path: string): T {
  return JSON.parse(requiredText(path)) as T;
}

describe('P09-7 F-012 actual exports and independent version mapping', () => {
  it('records only versions exported by the real Core/Host/Pi modules', () => {
    const evidence = requiredJson<EvidenceIndex>(F012_EVIDENCE_PATH);
    expect(evidence.schemaVersion).toBe(1);
    expect(evidence.kind).toBe('shiploop.p09-7.f012.evidence-index');
    expect(evidence.feature).toBe('P09-7');
    expect(evidence.task).toBe('F-012');
    expect(evidence.requirements.sha256).toBe(F012_REQUIREMENTS_SHA256);
    expect(core.HARNESS_VERSION_MAPPING).toEqual({
      harnessContractVersion: 2, legacyAdapterContractVersion: 1,
      requestSchemaVersion: 1, eventSchemaVersion: 1, resultSchemaVersion: 1, stopEvidenceSchemaVersion: 1,
    });
    expect(core.HARNESS_CONTRACT_VERSION).toBe(2);
    expect(core.RUNTIME_ADAPTER_CONTRACT_VERSION).toBe(1);
    expect(evidence.contract).toMatchObject({ ...core.HARNESS_VERSION_MAPPING, piAdapterVersion: '0.1.0', piSdkVersion: '1.5.0' });
    const pi = createPiRuntimeDescriptor({ providers: [{ providerId: 'provider', models: ['model'] }],
      permissionGrants: [], isolationModes: ['trusted_project'] });
    expect(pi).toMatchObject({ runtimeId: 'pi', contractVersion: 1, adapterVersion: '0.1.0', sdkVersion: '1.5.0' });
    expect(core.HARNESS_CAPABILITY_STATUSES).toEqual(['supported', 'unsupported', 'unverified']);
  });

  it('references the actual export surfaces used by the migration guide', () => {
    const doc = requiredText(F012_DOC_PATH);
    for (const name of ['validateHarnessAdapter', 'validateHarnessHandle', 'validateHarnessLifecycle',
      'assertHarnessRequirements', 'createLegacyHarnessBridge', 'createHarnessPreparation',
      'createStaticRuntimeRegistry', 'createRuntimeExecutionService']) {
      expect((core as unknown as Record<string, unknown>)[name], name).toBeTypeOf('function');
      expect(doc, name).toContain(name);
    }
    for (const name of ['createFakeHarness', 'FAKE_HARNESS_CAPABILITIES', 'createHarnessContractScope', 'checkHarnessContract']) {
      expect((testing as unknown as Record<string, unknown>)[name], name).toBeDefined();
      expect(doc, name).toContain(name);
    }
    for (const name of ['createPiHarnessBridge', 'createPiWorkRuntimeFactory']) {
      expect((piWorkRuntime as unknown as Record<string, unknown>)[name], name).toBeTypeOf('function');
      expect(doc, name).toContain(name);
    }
    const coreEntry = requiredText('packages/core/src/index.ts');
    const hostEntry = requiredText('packages/host/src/runtime/index.ts');
    expect(coreEntry).toContain("export * from './ports/harness-runtime.js'");
    expect(coreEntry).toContain('createLegacyHarnessBridge');
    expect(coreEntry).toContain('createHarnessPreparation');
    expect(hostEntry).toContain('createPiWorkRuntimeFactory');
    expect(hostEntry).toContain('createPiHarnessBridge');
  });

  it('keeps v1, v2, schemas and adapter declarations independently versioned', () => {
    const doc = requiredText(F012_DOC_PATH);
    for (const token of ['HARNESS_CONTRACT_VERSION = 2', 'RUNTIME_ADAPTER_CONTRACT_VERSION = 1',
      'legacy_start_on_first_send', '0.1.0', '1.5.0', '1.0', 'local-contract']) {
      expect(doc, token).toContain(token);
    }
    expect(doc).toContain('不能统一改成同一个版本号');
    expect(doc).toContain('requestSchemaVersion');
    expect(doc).toContain('eventSchemaVersion');
    expect(doc).toContain('resultSchemaVersion');
    expect(doc).toContain('stopEvidenceSchemaVersion');
  });
});

describe('Node/macOS directed compatibility matrix matches the configured support ranges', () => {
  it('derives 22/24/26 from package engines and records every unexecuted layer as not_run', () => {
    const evidence = requiredJson<EvidenceIndex>(F012_EVIDENCE_PATH);
    const manifest = requiredJson<{ engines: { node: string }; os: readonly string[] }>('package.json');
    const supported = manifest.engines.node.match(/\^[0-9.]+/g)?.map(value => value.slice(1)) ?? [];
    expect(supported).toEqual(['22.19.0', '24.14.1', '26.7.0']);
    expect(evidence.nodeMatrix.map(row => row.version)).toEqual(supported);
    expect(evidence.nodeMatrix.map(row => row.supported)).toEqual(['^22.19.0', '^24.14.1', '^26.7.0']);
    for (const row of evidence.nodeMatrix) {
      expect(row.featureGate).toBe('not_run');
      expect(row.phaseMatrix).toBe('not_run');
      expect(row.ci).toBe('not_run');
    }
    expect(evidence.nodeMatrix.find(row => row.version === '22.19.0')?.taskLocal).toBe('executed');
    for (const version of ['24.14.1', '26.7.0']) {
      expect(evidence.nodeMatrix.find(row => row.version === version)?.taskLocal, version).toBe('not_run');
    }
    expect(requiredText('.nvmrc').trim()).toBe('22.19.0');
    expect(requiredText('.node-version').trim()).toBe('22.19.0');
    const compatibility = requiredJson<{ toolchain: { node: string }; platforms: readonly string[] }>('distribution-compatibility.json');
    expect(compatibility.toolchain.node).toBe('22.19.0');
    expect(compatibility.platforms).toEqual(['darwin']);
    expect(manifest.os).toEqual(['darwin']);
    const workflow = requiredText('.github/workflows/node-compatibility.yml');
    for (const version of supported) expect(workflow).toContain(`'${version}'`);
    expect(workflow).toContain('runs-on: macos-15');
    expect(evidence.platformMatrix).toHaveLength(1);
    expect(evidence.platformMatrix[0]).toMatchObject({ taskLocalDocCheck: 'executed', processCrossLayer: 'not_run',
      phaseMatrix: 'not_run', ci: 'not_run' });
    expect(process.platform).toBe('darwin');
    const doc = requiredText(F012_DOC_PATH);
    for (const version of ['Node 22.19.0', 'Node 24.14.1', 'Node 26.7.0', 'macOS 26.6.2', 'arm64']) {
      expect(doc, version).toContain(version);
    }
    expect(doc).toContain('不以一个版本通过代替三版本通过');
    expect(doc).toContain('未升级本机工具链');
  });

  it('records the single real task-local check without promoting it to Feature/Phase evidence', () => {
    const evidence = requiredJson<EvidenceIndex>(F012_EVIDENCE_PATH);
    expect(evidence.taskLocalCheck).toMatchObject({ status: 'executed', exitCode: 0, node: '22.19.0',
      baselineHead: 'f0b5ec932cb47989c5e5a34b2650753d5c2963e9' });
    expect(evidence.taskLocalCheck.command).toContain('packages/core/src/adapters/process/scoped-check.ts');
    expect(evidence.taskLocalCheck.command).toContain('p09-f07-t012');
    expect(evidence.taskLocalCheck.command).toContain('test/modules/p09/f07/t012.test.ts');
    expect(evidence.taskLocalCheck.testCount).toBeGreaterThanOrEqual(10);
    expect(evidence.taskLocalCheck.evidence).toContain('Task 局部');
    expect(evidence.layers.map(layer => layer.id)).toEqual(F012_LAYERS.map(layer => layer.id));
    expect(evidence.layers.find(layer => layer.id === 'task-local')?.status).toBe('executed');
    for (const id of ['feature-gate', 'phase-integration', 'ci-full-repo']) {
      expect(evidence.layers.find(layer => layer.id === id)?.status, id).toBe('not_run');
    }
    const doc = requiredText(F012_DOC_PATH);
    for (const token of ['Task 局部', 'Feature 门禁', 'Phase 集成', 'CI 全仓', 'not_run', '正式 Host',
      '临时 dataRoot', '不修改完成状态']) {
      expect(doc, token).toContain(token);
    }
  });
});

describe('Phase-required scenario union is deduplicated and keeps not_run status', () => {
  it('covers every source Task exactly once in the union while retaining F-010/F-011 identities', () => {
    const ids = F012_PHASE_SCENARIOS.map(scenario => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining([
      'H7-NORMAL-EXECUTION', 'H7-RESULT-USAGE', 'H7-SENSITIVE-OBSERVATION', 'H7-RECORDER-FAILURE',
      'H7-DELIVERY-DUPLICATE-START-SEND', 'H7-DELIVERY-CANCEL-COMPLETE',
      'H7-FENCING-LATE-GENERATION', 'H7-FENCING-HOST-RESTART',
      'H7-STOP-RESULT-FIRST', 'H7-STOP-NONZERO-EXIT', 'H7-STOP-TIMEOUT', 'H7-STOP-RUNNER-CRASH', 'H7-STOP-CONTROL-LOSS',
    ]));
    const covered = new Set(F012_PHASE_SCENARIOS.flatMap(scenario => scenario.sources));
    expect([...covered].sort()).toEqual([...TASK_FILES].filter(task => task !== 'F-012').sort());
    const groups = new Set(F012_PHASE_SCENARIOS.map(scenario => scenario.group));
    expect([...groups].sort()).toEqual(['authorization', 'delivery', 'evidence', 'execution', 'fencing',
      'pi-bridge', 'recording', 'security', 'unknown-stop'].sort());
  });

  it('requires trigger, components, expected facts and three distinct evidence classes per row', () => {
    const doc = requiredText(F012_DOC_PATH);
    const surfaceKeys = Object.keys(F012_EVIDENCE_SURFACES);
    const distinctSets = new Set<string>();
    for (const scenario of F012_PHASE_SCENARIOS) {
      expect(scenario.status).toBe('not_run');
      expect(scenario.sources.length, scenario.id).toBeGreaterThan(0);
      expect(scenario.trigger.length, scenario.id).toBeGreaterThan(20);
      expect(scenario.components.length, scenario.id).toBeGreaterThanOrEqual(3);
      expect(scenario.expectedFacts.length, scenario.id).toBeGreaterThanOrEqual(3);
      expect(scenario.evidenceClasses.length, scenario.id).toBeGreaterThanOrEqual(3);
      expect(new Set(scenario.evidenceClasses).size, scenario.id).toBe(scenario.evidenceClasses.length);
      for (const surface of scenario.evidenceClasses) {
        expect(surfaceKeys, `${scenario.id}:${surface}`).toContain(surface);
      }
      distinctSets.add(scenario.evidenceClasses.join('|'));
      const row = doc.split('\n').find(line => line.startsWith(`| \`${scenario.id}\``));
      expect(row, scenario.id).toBeDefined();
      expect(row, scenario.id).toContain('not_run');
    }
    expect(distinctSets.size).toBeGreaterThanOrEqual(6);
    for (const [surface, description] of Object.entries(F012_EVIDENCE_SURFACES)) {
      expect(doc, surface).toContain(surface);
      expect(description.length, surface).toBeGreaterThan(30);
    }
  });

  it('marks missing F-010 phase assets as not present instead of inventing runnable evidence', () => {
    const doc = requiredText(F012_DOC_PATH);
    const f010 = requiredJson<PhaseIndex>(F012_F010_PHASE_INDEX_PATH);
    const evidence = requiredJson<EvidenceIndex>(F012_EVIDENCE_PATH);
    const absent = new Set(evidence.absentAssets.map(item => item.path));
    expect(f010.phase_status).toBe('not_run');
    for (const test of f010.projects[0]!.tests) {
      expect(existsSync(resolve(ROOT, test.file)), test.file).toBe(false);
      expect(absent.has(test.file), test.file).toBe(true);
      expect(doc, test.file).toContain(test.file);
    }
    expect(evidence.absentAssets).toHaveLength(4);
    for (const item of evidence.absentAssets) {
      expect(item.registeredBy).toBe('F-010');
      expect(item.reason.length).toBeGreaterThan(10);
    }
    for (const scenario of F012_PHASE_SCENARIOS) {
      const assetsExist = scenario.assets.every(asset => existsSync(resolve(ROOT, asset.path)));
      if (scenario.assetStatus === 'registered_not_present') {
        expect(assetsExist, scenario.id).toBe(false);
      } else {
        expect(assetsExist, scenario.id).toBe(true);
      }
    }
    for (const path of ['test/phase/p09/harness-faults.test.ts', 'test/modules/runtime/p04-1-pi-composition.test.ts',
      'test/modules/runtime/p04-1-pi-stopping.test.ts', 'test/modules/runtime/p03-6-vertical-integration.test.ts']) {
      expect(existsSync(resolve(ROOT, path)), path).toBe(true);
      expect(doc, path).toContain(path);
    }
  });
});

describe('Feature/Task/Phase indexes and evidence SHAs match the actual files', () => {
  it('registers F-001..F-012 task indexes and the real F-012 local entry', () => {
    const feature = requiredJson<FeatureIndex>(F012_FEATURE_INDEX_PATH);
    expect(feature.schema_version).toBe(1);
    expect(feature.kind).toBe('feature');
    expect(feature.scope.length).toBeGreaterThan(20);
    expect(feature.tasks.map(task => task.task_id)).toEqual(TASK_FILES);
    for (const task of feature.tasks) {
      expect(existsSync(resolve(ROOT, task.index)), task.index).toBe(true);
      const index = requiredJson<TaskIndex>(task.index);
      expect(index.schema_version).toBe(2);
      expect(index.task_id).toBe(task.task_id);
      expect(index.projects[0]?.id).toBe('shiploop');
      for (const test of index.projects[0]?.tests ?? []) {
        expect(existsSync(resolve(ROOT, test.file)), test.file).toBe(true);
      }
    }
    const task = requiredJson<TaskIndex>(F012_TASK_INDEX_PATH);
    expect(task.task_id).toBe('F-012');
    expect(task.projects[0]?.tests[0]).toMatchObject({ file: 'test/modules/p09/f07/t012.test.ts', all: true });
    for (const path of [F012_F008_PHASE_INDEX_PATH, F012_F010_PHASE_INDEX_PATH, F012_F011_PHASE_INDEX_PATH]) {
      expect(existsSync(resolve(ROOT, path)), path).toBe(true);
    }
    for (const path of [F012_F008_PHASE_INDEX_PATH, F012_F011_PHASE_INDEX_PATH]) {
      const phase = requiredJson<PhaseIndex>(path);
      expect(phase.schema_version).toBe(2);
      expect(phase.phase_status).toBe('not_run');
      for (const test of phase.projects[0]?.tests ?? []) {
        expect(existsSync(resolve(ROOT, test.file)), `${path}:${test.file}`).toBe(true);
      }
    }
  });

  it('recomputes every recorded test/fixture SHA-256 and keeps test SHA in the guide', () => {
    const evidence = requiredJson<EvidenceIndex>(F012_EVIDENCE_PATH);
    const doc = requiredText(F012_DOC_PATH);
    const recorded = new Map(evidence.evidence.map(item => [item.path, item.sha256]));
    for (const path of [...F012_REQUIRED_TEST_PATHS, ...F012_FIXTURE_PATHS]) {
      expect(recorded.has(path), path).toBe(true);
      const actual = createHash('sha256').update(readFileSync(resolve(ROOT, path))).digest('hex');
      expect(recorded.get(path), path).toBe(actual);
      expect(doc, path).toContain(actual);
    }
    for (const item of evidence.evidence) {
      expect(existsSync(resolve(ROOT, item.path)), item.path).toBe(true);
      const actual = createHash('sha256').update(readFileSync(resolve(ROOT, item.path))).digest('hex');
      expect(item.sha256, item.path).toBe(actual);
    }
  });

  it('keeps the guide tied to the fixed requirements hash and the final changed-file list', () => {
    const doc = requiredText(F012_DOC_PATH);
    for (const token of F012_REQUIRED_DOC_TOKENS) expect(doc, token).toContain(token);
    expect(doc).toContain(F012_REQUIREMENTS_SHA256);
    for (const path of [F012_DOC_PATH, F012_EVIDENCE_PATH, 'test/helpers/harness-f012/matrix.ts',
      'test/modules/p09/f07/t012.test.ts', F012_FEATURE_INDEX_PATH, F012_TASK_INDEX_PATH,
      'test/index/phases/P09/features/P09-7/tasks/F-008.json',
      'test/index/phases/P09/features/P09-7/tasks/F-009.json',
      'test/index/phases/P09/features/P09-7/tasks/F-011.json',
      F012_F008_PHASE_INDEX_PATH, F012_F011_PHASE_INDEX_PATH]) {
      expect(doc, path).toContain(path);
    }
    expect(doc).toContain('Pi 保留');
    expect(doc).toContain('Codex/Claude 生产路由尚未接入');
    expect(doc).toContain('P09-13');
    expect(doc).toContain('负责人确认');
    expect(doc).toContain('pending');
  });
});
