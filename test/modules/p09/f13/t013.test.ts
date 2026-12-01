import { describe, expect, it } from 'vitest';
const load = () => import('../../../../scripts/acceptance/p09-live.ts').catch(() => null);

describe('P09 live matrix admission', () => {
  it('registers all six cells without starting or claiming a live run', async () => {
    const module = await load();
    expect(module?.createP09LivePlan).toBeTypeOf('function');
    if (!module) return;
    const result = module.createP09LivePlan();
    expect(result).toHaveLength(6);
    expect(result.map(x => `${x.nodeMajor}:${x.runtime}`)).toEqual(['22:codex', '22:claude', '24:codex', '24:claude', '26:codex', '26:claude']);
    expect(result.every(x => x.status === 'not_run' && x.reason === 'authorization_required')).toBe(true);
  });
  it('selects only an explicitly requested cell while retaining the rest as not_run', async () => {
    const module = await load();
    expect(module?.createP09LivePlan).toBeTypeOf('function');
    if (!module) return;
    const result = module.createP09LivePlan({ nodeMajor: 24, runtime: 'claude' });
    expect(result.find(x => x.nodeMajor === 24 && x.runtime === 'claude')?.reason).toBe('authorization_required');
    expect(result.filter(x => x.reason === 'not_selected')).toHaveLength(5);
    expect(result.every(x => x.status === 'not_run')).toBe(true);
  });
  it('rejects invalid matrix selections', async () => {
    const module = await load();
    expect(module?.createP09LivePlan).toBeTypeOf('function');
    if (!module) return;
    expect(() => module.createP09LivePlan({ nodeMajor: 20, runtime: 'codex' } as never)).toThrow('invalid_live_selection');
  });
});
