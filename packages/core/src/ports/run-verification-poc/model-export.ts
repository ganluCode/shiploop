import { createRunMachine, RUN_MODEL_STATES, type RunModelEvent, type RunRejectionReason } from './run-machine.js';
import { createVerificationMachine } from './verification-machine.js';
import { VERIFICATION_STATES, type VerificationEvent } from './contract.js';

export interface PocTransition {
  readonly source: string;
  readonly event: string;
  readonly target: string;
  readonly guard: string | null;
}
export interface PocIllegalEvent {
  readonly source: string;
  readonly event: string;
  readonly reason: 'event_not_allowed';
}
export interface PocPathStep extends PocTransition {}
export interface PocModelCases {
  readonly legalPaths: readonly (readonly PocPathStep[])[];
  readonly illegalEvents: readonly PocIllegalEvent[];
}
export interface PocMachineExport {
  readonly states: readonly string[];
  readonly events: readonly string[];
  readonly transitions: readonly PocTransition[];
  readonly rejectionReasons: readonly string[];
}
export interface PocModelExport {
  readonly schemaVersion: 1;
  readonly run: PocMachineExport;
  readonly verification: PocMachineExport;
  readonly cases: { readonly run: PocModelCases; readonly verification: PocModelCases };
  readonly mermaid: string;
  readonly sideEffects: { readonly actorStarted: false; readonly io: false; readonly businessCommand: false };
}

const RUN_EVENTS: readonly RunModelEvent['type'][] = [
  'preflight', 'dispatch', 'pause', 'pause-boundary', 'resume', 'stop', 'stop-observed',
  'complete', 'fail', 'recover', 'graceful-shutdown', 'retry-final',
];
const VERIFICATION_EVENTS: readonly VerificationEvent['type'][] = ['start', 'retry-verification', 'finish', 'continue-passed'];
const RUN_REJECTIONS: readonly RunRejectionReason[] = [
  'event_not_allowed', 'already_terminal', 'pause_already_requested', 'stop_already_requested',
  'gate_not_confirmed', 'gate_expired', 'stop_not_confirmed', 'retry_final_identity_mismatch',
];
const VERIFICATION_REJECTIONS = ['event_not_allowed', 'identity_mismatch', 'stop_not_confirmed', 'model_facts_missing', 'evidence_invalid', 'approval_unknown'];
const GATE_LABELS: Readonly<Record<string, string>> = {
  dispatch: '门禁: authorization/budget/occupancy/lease',
  resume: '门禁: authorization/budget/occupancy/lease',
  recover: '门禁: authorization/budget/occupancy/lease',
  complete: '门禁: evidence',
  'retry-final': '门禁: authorization/budget/occupancy/lease/evidence/git',
  'retry-verification': '门禁: stop/identity',
  finish: '门禁: evidence/approval/identity',
  'continue-passed': '门禁: approval/evidence/identity',
  'stop-observed': '门禁: stop confirmation',
};

type StateConfig = { readonly on?: Readonly<Record<string, unknown>> };

function targetOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.length === 1 && typeof value[0] === 'string' ? value[0] : null;
  if (typeof value === 'object' && value !== null && 'target' in value) return targetOf(value.target);
  return null;
}

function extractTransitions(states: readonly string[], config: Readonly<Record<string, StateConfig>>): PocTransition[] {
  const result: PocTransition[] = [];
  for (const source of states) {
    const on = config[source]?.on ?? {};
    for (const event of Object.keys(on).sort()) {
      const value = on[event];
      const branches = Array.isArray(value) ? value : [value];
      for (const branch of branches) {
        const target = targetOf(branch);
        if (target !== null) result.push({ source, event, target, guard: null });
      }
    }
  }
  return result.sort((a, b) => `${a.source}:${a.event}:${a.target}`.localeCompare(`${b.source}:${b.event}:${b.target}`));
}

function casesFor(states: readonly string[], events: readonly string[], transitions: readonly PocTransition[], maxDepth: number): PocModelCases {
  const bySource = new Map<string, PocTransition[]>();
  for (const transition of transitions) (bySource.get(transition.source) ?? bySource.set(transition.source, []).get(transition.source)!).push(transition);
  const legalPaths: PocPathStep[][] = [];
  const seenEdges = new Set<string>();
  const queue: { state: string; path: PocPathStep[] }[] = states.map(state => ({ state, path: [] }));
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.path.length >= maxDepth) continue;
    for (const transition of bySource.get(current.state) ?? []) {
      const edge = `${transition.source}:${transition.event}:${transition.target}`;
      if (seenEdges.has(edge)) continue;
      seenEdges.add(edge);
      const path = [...current.path, transition];
      legalPaths.push(path);
      queue.push({ state: transition.target, path });
    }
  }
  const illegalEvents: PocIllegalEvent[] = [];
  for (const source of states) {
    const supported = new Set((bySource.get(source) ?? []).map(item => item.event));
    const event = events.find(candidate => !supported.has(candidate));
    if (event !== undefined) illegalEvents.push({ source, event, reason: 'event_not_allowed' });
  }
  return { legalPaths, illegalEvents };
}

function machineExport(states: readonly string[], events: readonly string[], config: Readonly<Record<string, StateConfig>>, rejectionReasons: readonly string[], maxDepth: number): { machine: PocMachineExport; cases: PocModelCases } {
  const transitions = extractTransitions(states, config);
  return {
    machine: { states: [...states], events: [...events], transitions, rejectionReasons: [...rejectionReasons] },
    cases: casesFor(states, events, transitions, maxDepth),
  };
}

function mermaidFor(run: PocMachineExport, verification: PocMachineExport): string {
  const lines = ['flowchart TD', '  subgraph Run', ...run.states.map(state => `    run_${state.replaceAll('-', '_')}[${state}]`), '  end', '  subgraph Verification', ...verification.states.map(state => `    verification_${state.replaceAll('-', '_')}[${state}]`), '  end'];
  for (const [prefix, machine] of [['run', run], ['verification', verification]] as const) {
    for (const transition of machine.transitions) {
      const gate = GATE_LABELS[transition.event];
      const label = gate === undefined ? transition.event : `${transition.event} / ${gate}`;
      lines.push(`  ${prefix}_${transition.source.replaceAll('-', '_')} -->|${label}| ${prefix}_${transition.target.replaceAll('-', '_')}`);
    }
    lines.push(`  ${prefix}_reject[拒绝分支: ${machine.rejectionReasons.join(', ')}]`);
    lines.push(`  ${prefix}_${machine.states[0]!.replaceAll('-', '_')} -.->|拒绝/门禁| ${prefix}_reject`);
  }
  lines.push('  %% 导出只读取 machine.config，不启动 actor，不执行业务命令');
  return lines.join('\n');
}

export function generatePocTransitionCases(options: { readonly maxDepth?: number } = {}): PocModelExport['cases'] {
  const maxDepth = options.maxDepth ?? 8;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 32) throw new RangeError('maxDepth must be an integer from 1 to 32');
  const runConfig = createRunMachine().config.states as Readonly<Record<string, StateConfig>>;
  const verificationConfig = createVerificationMachine().config.states as Readonly<Record<string, StateConfig>>;
  return {
    run: casesFor(RUN_MODEL_STATES, RUN_EVENTS, extractTransitions(RUN_MODEL_STATES, runConfig), maxDepth),
    verification: casesFor(VERIFICATION_STATES, VERIFICATION_EVENTS, extractTransitions(VERIFICATION_STATES, verificationConfig), maxDepth),
  };
}

export function exportPocModel(options: { readonly maxDepth?: number } = {}): PocModelExport {
  const maxDepth = options.maxDepth ?? 8;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 32) throw new RangeError('maxDepth must be an integer from 1 to 32');
  const run = machineExport(RUN_MODEL_STATES, RUN_EVENTS, createRunMachine().config.states as Readonly<Record<string, StateConfig>>, RUN_REJECTIONS, maxDepth);
  const verification = machineExport(VERIFICATION_STATES, VERIFICATION_EVENTS, createVerificationMachine().config.states as Readonly<Record<string, StateConfig>>, VERIFICATION_REJECTIONS, maxDepth);
  return {
    schemaVersion: 1,
    run: run.machine,
    verification: verification.machine,
    cases: { run: run.cases, verification: verification.cases },
    mermaid: mermaidFor(run.machine, verification.machine),
    sideEffects: { actorStarted: false, io: false, businessCommand: false },
  };
}