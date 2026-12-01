import { resolveRuntimeInput, validateRuntimeAdapterDescriptor } from '../../packages/core/src/ports/runtime-registry.js';
import type { RuntimeRegistry } from '../../packages/core/src/ports/runtime-registry.js';

const requirements = ['FR-1', 'FR-2', 'FR-3', 'FR-4', 'FR-5', 'FR-6'];
const layers = ['code-delivery', 'task-local', 'feature-gate', 'phase-integration', 'live', 'manual'];
const requiredChecks: Record<string, [string, string]> = {
  'P09-CODE-DELIVERY': ['FR-6', 'code-delivery'], 'P09-TASK-LOCAL': ['FR-6', 'task-local'],
  'P09-FEATURE-GATE': ['FR-4', 'feature-gate'], 'P09-HARNESS-LIFECYCLE': ['FR-1', 'phase-integration'],
  'P09-FAILURE-RECOVERY': ['FR-2', 'phase-integration'], 'P09-CONFIG-FREEZE': ['FR-3', 'phase-integration'],
  'P09-DELIVERY-DAG': ['FR-4', 'phase-integration'], 'P09-NOTIFICATIONS': ['FR-5', 'phase-integration'],
  'P09-REPORT': ['FR-6', 'phase-integration'], 'P09-LIVE-SMOKE': ['FR-1', 'live'],
  'P09-LIVE-FEATURE': ['FR-4', 'live'], 'P09-OWNER': ['FR-6', 'manual'],
};
const mapping: Record<string, string> = { pi_agent: 'pi', codex_cli: 'codex', claude_code: 'claude-cli' };

export function validateP09Checklist(value: unknown): void {
  if (!value || typeof value !== 'object') throw new Error('invalid checklist');
  const v = value as { version?: unknown; phase?: unknown; requirements?: unknown; items?: unknown; matrix?: unknown };
  if (v.version !== 1 || v.phase !== 'P09' || !Array.isArray(v.requirements) || JSON.stringify(v.requirements) !== JSON.stringify(requirements) || !Array.isArray(v.items) || !Array.isArray(v.matrix)) throw new Error('invalid checklist version or structure');
  const ids = new Set<string>();
  const covered = new Set<string>();
  const coveredLayers = new Set<string>();
  for (const item of v.items) {
    if (!item || typeof item.id !== 'string' || !item.id.startsWith('P09-') || ids.has(item.id) || !requirements.includes(item.requirement) || !layers.includes(item.layer) || item.required !== true || typeof item.description !== 'string' || !item.description.trim()) throw new Error('invalid check');
    const frozen = requiredChecks[item.id];
    if (!frozen || frozen[0] !== item.requirement || frozen[1] !== item.layer) throw new Error('invalid check mapping');
    ids.add(item.id); covered.add(item.requirement); coveredLayers.add(item.layer);
  }
  if (Object.keys(requiredChecks).some(id => !ids.has(id)) || requirements.some(x => !covered.has(x)) || layers.some(x => !coveredLayers.has(x))) throw new Error('missing coverage');
  const cells = new Set<string>();
  for (const cell of v.matrix) {
    if (!cell || cell.platform !== 'macOS' || ![22,24,26].includes(cell.node) || !['pi','codex','claude-cli'].includes(cell.runtime) || !['offline','live'].includes(cell.category)) throw new Error('invalid matrix cell');
    const key = `${cell.category}:${cell.runtime}:${cell.node}`;
    if (cells.has(key)) throw new Error('duplicate matrix cell');
    cells.add(key);
  }
  for (const node of [22,24,26]) for (const runtime of ['pi','codex','claude-cli']) {
    if (!cells.has(`offline:${runtime}:${node}`) || (runtime !== 'pi' && !cells.has(`live:${runtime}:${node}`))) throw new Error('missing matrix cell');
  }
}

export function aggregateP09(results: readonly {id?: string; status: 'pass' | 'fail' | 'not_run'; evidence: boolean}[], manualBlocked = false): 'pass' | 'fail' | 'not_run' {
  if (results.some(r => r.status === 'fail')) return 'fail';
  const ids = results.map(r => r.id);
  if (manualBlocked || new Set(ids).size !== ids.length || Object.keys(requiredChecks).some(id => !ids.includes(id)) || ids.some(id => !id || !Object.hasOwn(requiredChecks, id)) || results.some(r => r.status !== 'pass' || r.evidence !== true)) return 'not_run';
  return 'pass';
}

/** 映射只确认现有 ID 与版本；实际授权及别名以可信注册表为准。 */
export function resolveP09Runtime(input: string, runtimeId: string, schemaVersion: number, contractVersion: number, registry?: RuntimeRegistry): string {
  if (!Object.hasOwn(mapping, input) || mapping[input] !== runtimeId) throw new Error('unknown runtime mapping');
  validateRuntimeAdapterDescriptor({ schemaVersion, runtimeId, contractVersion, adapterVersion: '1', providers: [], permissionGrants: [], isolationModes: [] });
  if (registry && resolveRuntimeInput(input, registry).resolvedRuntime !== runtimeId) throw new Error('runtime registry mismatch');
  return runtimeId;
}
