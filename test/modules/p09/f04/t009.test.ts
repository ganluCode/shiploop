import { describe, expect, it, vi } from 'vitest';
import { createPocObservation, createPocSwitch, type PocTransitionObservation } from '../../../../packages/core/src/ports/run-verification-poc/poc-assembly.ts';
import { PublicError } from '../../../../packages/core/src/ports/commands.ts';

const transition: PocTransitionObservation = {
  projectId: 'project', featureId: 'feature', taskId: 'task', runId: 'run', attemptId: 'attempt', sessionId: 'session',
  revision: 3, transition: 'pause', sourceState: 'running', targetState: 'paused', reasonCode: null,
};

describe('P09-4 F-009 PoC 装配与观测', () => {
  it('默认关闭且启用时只允许受信注册项', () => {
    expect(createPocSwitch()).toEqual({ enabled: false });
    expect(createPocSwitch({ enabled: true })).toEqual({ enabled: true });
    expect(() => createPocSwitch({ enabled: 'true' })).toThrow();
  });

  it('观测关联安全身份和转换，不输出快照、路径或凭据', () => {
    const records: unknown[] = [];
    const observer = createPocObservation({ write: record => { records.push(record); } });
    observer.transition(transition);
    expect(records[0]).toMatchObject({
      event: 'execution.model.transition', projectId: 'project', featureId: 'feature', taskId: 'task', runId: 'run',
      attemptId: 'attempt', sessionId: 'session', revision: 3, transition: 'pause',
      sourceState: 'running', targetState: 'paused',
    });
    expect(JSON.stringify(records[0])).not.toContain('snapshot');
    expect(JSON.stringify(records[0])).not.toContain('secret');
  });

  it('观测失败不改变决策，未知身份留空，拒绝保留公共错误语义', () => {
    const observer = createPocObservation({ write: () => { throw new Error('sink_failed'); } });
    expect(() => observer.transition({ ...transition, projectId: null, reasonCode: 'already_terminal' })).not.toThrow();
    const error = new PublicError('conflict', 'execution.resume', undefined, { details: { reason: 'already_terminal' } });
    expect(error.toErrorShape()).toEqual({ code: 'conflict', message: '请求冲突', details: { reason: 'already_terminal' } });
  });
});
