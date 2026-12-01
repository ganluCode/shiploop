import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createP09Run, saveP09Check, verifyP09Run, type P09Identity } from '../../../../scripts/acceptance/p09-evidence.js';

const hash = 'a'.repeat(64);
const identity: P09Identity = { runId: 'run-1', commit: 'b'.repeat(40), tree: 'c'.repeat(40), sourceDirty: false, inputDigest: hash, lockDigest: hash, scopeDigest: hash, platform: 'darwin', arch: 'arm64', nodeVersion: '22.19.0', npmVersion: '10.9.3', nodeExecutableDigest: hash, npmExecutableDigest: hash, harness: null };
const facts = [
  { category: 'sqlite', source: 'sqlite-readonly', state: 'passed', attemptId: 'attempt-1' },
  { category: 'git', source: 'git', head: 'b'.repeat(40), tree: 'c'.repeat(40), worktree: 'registered' },
  { category: 'host', source: 'host-receipt', receiptId: 'receipt-1', status: 'accepted' },
  { category: 'process', source: 'process-probe', processId: '123', stopped: true },
  { category: 'notification', source: 'delivery-store', deliveryId: 'delivery-1', status: 'delivered' },
  { category: 'usage', source: 'runtime-usage', inputTokens: 1, outputTokens: 2 },
] as const;
const check = { checkId: 'P09-REPORT', argvDigest: hash, startedAt: '2026-11-27T00:00:00.000Z', endedAt: '2026-11-27T00:00:01.000Z', durationMs: 1000, exitCode: 0, signal: null, timedOut: false, assertions: [{ id: 'a', passed: true }], facts };
const categories = facts.map(f => f.category);

describe('P09 证据封套', () => {
  it('保留脱敏副本并在清理来源后离线核验，拒绝身份错配、缺事实和篡改', () => {
    const root = mkdtempSync(join(tmpdir(), 'p09-evidence-'));
    const source = mkdtempSync(join(tmpdir(), 'p09-source-'));
    const output = join(source, 'output.json');
    writeFileSync(output, JSON.stringify({ result: 'ok', token: 'secret-value', prompt: 'private prompt', path: '/Users/person/private', code: 'private source' }));
    createP09Run(root, identity);
    saveP09Check(root, identity, check, output);
    rmSync(source, { recursive: true });
    expect(() => verifyP09Run(root, identity, ['P09-REPORT'], categories)).not.toThrow();
    const body = readFileSync(join(root, 'run-1', 'P09-REPORT.output.json'), 'utf8');
    for (const secret of ['secret-value', 'private prompt', '/Users/person/private', 'private source']) expect(body).not.toContain(secret);
    expect(() => verifyP09Run(root, { ...identity, scopeDigest: 'f'.repeat(64) }, ['P09-REPORT'], categories)).toThrow();
    expect(() => verifyP09Run(root, identity, ['missing'], categories)).toThrow();
    expect(() => createP09Run(root, identity)).toThrow();
    writeFileSync(join(root, 'run-1', 'P09-REPORT.output.json'), '{}');
    expect(() => verifyP09Run(root, identity, ['P09-REPORT'], categories)).toThrow();
  });
  it('拒绝空证据、缺类别、重复检查、脏树正式验收和路径逃逸', () => {
    const root = mkdtempSync(join(tmpdir(), 'p09-evidence-'));
    const output = join(root, 'out.json');
    writeFileSync(output, '{}');
    createP09Run(root, identity);
    expect(() => saveP09Check(root, identity, { ...check, facts: [] }, output)).toThrow();
    writeFileSync(output, '{"result":"ok"}');
    saveP09Check(root, identity, { ...check, facts: [facts[0]] }, output);
    expect(() => saveP09Check(root, identity, check, output)).toThrow();
    expect(() => verifyP09Run(root, identity, ['P09-REPORT'], categories)).toThrow();
    expect(() => verifyP09Run(root, { ...identity, sourceDirty: true }, ['P09-REPORT'], ['sqlite'])).toThrow();
    expect(() => createP09Run(root, { ...identity, runId: '../escape' })).toThrow();
    symlinkSync(root, join(root, 'link'));
    expect(() => createP09Run(join(root, 'link'), { ...identity, runId: 'new' })).toThrow();
  });
});
