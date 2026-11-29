import { describe, expect, it } from 'vitest';
import {
  exportPocModel,
  generatePocTransitionCases,
  type PocModelExport,
} from '../../../../packages/core/src/ports/run-verification-poc/model-export.js';
import { RUN_MODEL_STATES } from '../../../../packages/core/src/ports/run-verification-poc/run-machine.js';
import { VERIFICATION_STATES } from '../../../../packages/core/src/ports/run-verification-poc/contract.js';

type State = string;
const independentRunStates: readonly State[] = [
  'queued', 'preflight', 'running', 'pausing', 'paused', 'stopping', 'stopped',
  'interrupted', 'failed', 'completed',
];
const independentVerificationStates: readonly State[] = [
  'pending', 'running', 'passed', 'failed', 'repair_required',
  'manual_approval_required', 'error', 'inconclusive',
];
const runEvents = ['preflight', 'dispatch', 'pause', 'pause-boundary', 'resume', 'stop', 'stop-observed', 'complete', 'fail', 'recover', 'graceful-shutdown', 'retry-final'];
const verificationEvents = ['start', 'retry-verification', 'finish', 'continue-passed'];

function assertBoundedPaths(model: PocModelExport) {
  for (const path of [...model.cases.run.legalPaths, ...model.cases.verification.legalPaths]) {
    expect(path.length).toBeGreaterThan(0);
    expect(path.length).toBeLessThanOrEqual(8);
    expect(new Set(path.map(step => `${step.source}:${step.event}`)).size).toBe(path.length);
  }
}

describe('P09-4 F-010 模型驱动导出', () => {
  it('从实际 Run/Verification machine 生成稳定清单与 Mermaid，且图覆盖模型状态', () => {
    const first = exportPocModel();
    const second = exportPocModel();
    expect(first).toEqual(second);
    expect(first.run.states).toEqual([...RUN_MODEL_STATES]);
    expect(first.verification.states).toEqual([...VERIFICATION_STATES]);
    expect(first.mermaid).toContain('flowchart TD');
    for (const state of [...independentRunStates, ...independentVerificationStates]) expect(first.mermaid).toContain(state);
    expect(first.mermaid).toMatch(/gate|门禁/);
    expect(first.mermaid).toMatch(/reject|拒绝/);
    expect(first.sideEffects).toEqual({ actorStarted: false, io: false, businessCommand: false });
  });

  it('模型结构覆盖全部状态/事件，并生成合法路径与每个状态的非法事件样本', () => {
    const model = exportPocModel();
    expect(model.run.events).toEqual(runEvents);
    expect(model.verification.events).toEqual(verificationEvents);
    expect(new Set(model.cases.run.illegalEvents.map(item => item.source))).toEqual(new Set(independentRunStates));
    expect(new Set(model.cases.verification.illegalEvents.map(item => item.source))).toEqual(new Set(independentVerificationStates));
    expect(model.cases.run.legalPaths.length).toBeGreaterThan(0);
    expect(model.cases.verification.legalPaths.length).toBeGreaterThan(0);
    assertBoundedPaths(model);
    for (const machine of [model.run, model.verification]) {
      const pathEdges = new Set(machine === model.run
        ? model.cases.run.legalPaths.flatMap(path => path.map(step => `${step.source}:${step.event}:${step.target}`))
        : model.cases.verification.legalPaths.flatMap(path => path.map(step => `${step.source}:${step.event}:${step.target}`)));
      for (const transition of machine.transitions) expect(pathEdges).toContain(`${transition.source}:${transition.event}:${transition.target}`);
    }
    for (const item of [...model.cases.run.illegalEvents, ...model.cases.verification.illegalEvents]) {
      expect(item.reason).toBe('event_not_allowed');
      expect(item.event).not.toBe('');
    }
  });

  it('独立不变量拒绝重开终态、允许关键控制语义并保留门禁拒绝原因', () => {
    const model = exportPocModel();
    const runTransitions = new Set(model.run.transitions.map(item => `${item.source}:${item.event}:${item.target}`));
    expect(runTransitions).toContain('paused:resume:queued');
    expect(runTransitions).toContain('stopping:stop-observed:stopped');
    expect(runTransitions).toContain('completed:retry-final:completed');
    expect(runTransitions).not.toContain('completed:resume:running');
    expect(runTransitions).not.toContain('stopped:resume:queued');
    expect(model.run.rejectionReasons).toEqual(expect.arrayContaining([
      'gate_not_confirmed', 'gate_expired', 'stop_not_confirmed', 'already_terminal',
    ]));
    expect(model.verification.rejectionReasons).toEqual(expect.arrayContaining(['identity_mismatch', 'stop_not_confirmed', 'model_facts_missing']));

    const generated = generatePocTransitionCases({ maxDepth: 6 });
    expect(generated).toEqual(model.cases);
  });
});
