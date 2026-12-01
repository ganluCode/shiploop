import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const path = 'acceptance/p09.checklist.json';

describe('P09 验收契约', () => {
  it('登记真实的机器可读清单', () => {
    expect(existsSync(path)).toBe(true);
  });
  it('验证冻结清单、矩阵、版本与状态聚合', async () => {
    const { validateP09Checklist, aggregateP09, resolveP09Runtime } = await import('../../../../scripts/acceptance/p09-config.js');
    const checklist = JSON.parse(readFileSync(path, 'utf8'));
    expect(() => validateP09Checklist(checklist)).not.toThrow();
    const bad = structuredClone(checklist);
    bad.items.push(bad.items[0]);
    expect(() => validateP09Checklist(bad)).toThrow();
    const missing = structuredClone(checklist);
    missing.matrix.pop();
    expect(() => validateP09Checklist(missing)).toThrow();
    const omitted = structuredClone(checklist);
    omitted.items = omitted.items.filter((item: { id: string }) => item.id !== 'P09-LIVE-FEATURE');
    expect(() => validateP09Checklist(omitted)).toThrow();
    const missingRequirement = structuredClone(checklist);
    missingRequirement.items = missingRequirement.items.filter((item: { requirement: string }) => item.requirement !== 'FR-2');
    expect(() => validateP09Checklist(missingRequirement)).toThrow();
    const invalidVersion = structuredClone(checklist);
    invalidVersion.version = 2;
    expect(() => validateP09Checklist(invalidVersion)).toThrow();
    expect(aggregateP09([{status:'pass', evidence:false}])).toBe('not_run');
    expect(aggregateP09([{status:'fail', evidence:false}, {status:'not_run', evidence:false}])).toBe('fail');
    expect(aggregateP09([{status:'pass', evidence:true}], true)).toBe('not_run');
    expect(aggregateP09([])).toBe('not_run');
    expect(aggregateP09([{status:'pass', evidence:true}])).toBe('not_run');
    expect(resolveP09Runtime('pi_agent', 'pi', 1, 1)).toBe('pi');
    expect(() => resolveP09Runtime('codex_cli', 'codex', 1, 3)).toThrow();
    expect(() => resolveP09Runtime('unknown', 'pi', 1, 1)).toThrow();
  });
});
