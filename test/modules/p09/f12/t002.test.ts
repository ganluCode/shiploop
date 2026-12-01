import { expect, it, vi } from 'vitest';
import { startProductionPlanningBridge } from '../../../../packages/host/src/runtime/production-planning-bridge.js';

it('restricts planning bridge access to its invocation grant and revokes it on close', async () => {
  const invoke = vi.fn(async () => ({ operation: 'task.read' as const, task: { id: 'task', title: 'planning', status: 'running', acceptance: [] } }));
  const revoke = vi.fn();
  const bridge = await startProductionPlanningBridge({ invoke, revoke });
  const url = `http://127.0.0.1:${bridge.port}/v1/work/tools`;
  try {
    const denied = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer invalid' }, body: '{}' });
    expect(denied.status).toBe(403);
    expect(invoke).not.toHaveBeenCalled();
    const request = { operation: 'planning.candidate.submit', payload: { candidate: '{}' } };
    const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${bridge.token}` }, body: JSON.stringify(request) });
    expect(response.status).toBe(200);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(request);
  } finally {
    bridge.close();
    bridge.close();
  }
  expect(revoke).toHaveBeenCalledOnce();
});
