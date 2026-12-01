
it('watch keeps querying the same receipt while the outcome remains pending', async () => {
  const f = fixture(); const stop = new AbortController(); const queried: string[] = []; let submitted = '';
  const client = { getProjectSettings: async () => null, submitCommand: async (cmd: { commandId: string }) => { submitted = cmd.commandId; throw new Error('lost'); }, getReceipt: async (id: string) => { queried.push(id); if (queried.length === 1) return { status: 'accepted' }; stop.abort(); return { status: 'completed', result: { revision: 1 } }; } } as unknown as HostClient;
  try {
    writeFileSync(f.file('config.json'), JSON.stringify({ schemaVersion: 2 }));
    expect(await watchProjectConfig({ projectId: 'p', inputFile: f.file('config.json'), client, json: true, intervalMs: 5, signal: stop.signal, io: { stdout: () => {}, stderr: () => {} } })).toBe(0);
    expect(queried).toEqual([submitted, submitted]);
  } finally { stop.abort(); f.close(); }
});

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { stringify } from 'yaml';
import { readSettingsFile } from '../../../../packages/cli/src/config-file.ts';
import { canonicalConfig, watchProjectConfig } from '../../../../packages/cli/src/config-watch.ts';
import type { HostClient } from '../../../../packages/host/src/index.ts';

const input = { schemaVersion: 2, harness: { runtime: 'pi_agent', model: 'p/m', timeout: 90000, retry: 2, fallback: { strategies: [{ runtime: 'pi', model: 'p/b' }, { runtime: 'codex_cli', model: 'o/c' }] } }, objectOverrides: { task: { task1: { strategies: { defaultStrategy: { runtime: 'pi', model: 'p/m' } }, harness: { runtime: 'claude_code', model: 'a/c', codemode: true } } } } };
function fixture() { const root = mkdtempSync(join(tmpdir(), 'f11-file-')); return { root, file: (name: string) => join(root, name), close: () => rmSync(root, { recursive: true, force: true }) }; }

it('normalizes JSON, YAML and YML including harness and object overrides', () => {
  const f = fixture();
  try {
    for (const ext of ['json', 'yaml', 'yml']) writeFileSync(f.file('config.' + ext), ext === 'json' ? JSON.stringify(input) : '# comment\n' + stringify(input));
    const values = ['json', 'yaml', 'yml'].map(ext => readSettingsFile(f.file('config.' + ext), 'config.update', true));
    expect(values[1]).toEqual(values[0]); expect(values[2]).toEqual(values[0]);
    expect(values[0]).toMatchObject({ harness: { runtime: 'pi_agent', provider: 'p', model: 'm', credentialRef: 'credential://pi/p', fallback: { strategies: [{ provider: 'p', model: 'b', credentialRef: 'credential://pi/p' }, { provider: 'o', model: 'c' }] } }, objectOverrides: { task: { task1: { strategies: { defaultStrategy: { provider: 'p', model: 'm', credentialRef: 'credential://pi/p' } }, harness: { provider: 'a', model: 'c' } } } } });
    expect((values[0].objectOverrides as typeof input.objectOverrides).task.task1.harness).not.toHaveProperty('credentialRef');
  } finally { f.close(); }
});

it('rejects unsafe input without exposing contents or paths', () => {
  const f = fixture();
  try {
    const cases: (string | Buffer)[] = ['x: 1\nx: 2', 'x: &a 1\ny: *a', 'x: !secret value', '---\nx: 1\n---\ny: 2', 'x: &unused 1', 'x: !!str value', 'password: MARKER_SECRET', Buffer.from([0xff]), 'x: ' + '['.repeat(70) + '0' + ']'.repeat(70), 'x: ' + 'a'.repeat(1_048_577)];
    for (const contents of cases) {
      const file = f.file('auth-path.yaml'); writeFileSync(file, contents);
      try { readSettingsFile(file, 'config.update', true); throw new Error('accepted unsafe input'); }
      catch (e) { const err = e as Error; expect(err.name).toBe('AppCliParseError'); expect(JSON.stringify(err) + err.message).not.toContain('MARKER_SECRET'); expect(JSON.stringify(err) + err.message).not.toContain(f.root); }
    }
  } finally { f.close(); }
});

it('canonical signatures ignore keys and preserve fallback order', () => {
  expect(canonicalConfig({ b: 1, a: [1, 2] })).toBe(canonicalConfig({ a: [1, 2], b: 1 }));
  expect(canonicalConfig({ a: [1, 2] })).not.toBe(canonicalConfig({ a: [2, 1] }));
});

it('watch retains last valid value, deduplicates and stops on external revision', async () => {
  const f = fixture(); const stop = new AbortController(); const events: string[] = []; let revision = 0; let writes = 0;
  const payload = { schemaVersion: 2, harness: { runtime: 'pi', model: 'p/m', fallback: { strategies: [{ runtime: 'pi', model: 'p/a' }, { runtime: 'pi', model: 'p/b' }] } } };
  let current: unknown = null;
  const client = { getProjectSettings: async () => current ? { revision, payload: current } : null, submitCommand: async (cmd: { payload: unknown }) => { writes++; current = cmd.payload; revision++; return { status: 'completed', result: { revision } }; }, getReceipt: async () => { throw new Error('unexpected'); } } as unknown as HostClient;
  try {
    writeFileSync(f.file('config.yaml'), stringify(payload));
    const run = watchProjectConfig({ projectId: 'project', inputFile: f.file('config.yaml'), client, json: true, intervalMs: 5, signal: stop.signal, io: { stdout: s => events.push(JSON.parse(s).event), stderr: () => {} } });
    await expect.poll(() => writes).toBe(1);
    writeFileSync(f.file('config.yaml'), '# comment\n' + stringify(payload));
    await new Promise(resolve => setTimeout(resolve, 30)); expect(writes).toBe(1);
    const reordered = structuredClone(payload); reordered.harness.fallback.strategies.reverse();
    writeFileSync(f.file('config.yaml'), stringify(reordered)); await expect.poll(() => writes).toBe(2);
    writeFileSync(f.file('config.yaml'), 'x: ['); await expect.poll(() => events.includes('invalid')).toBe(true); expect(writes).toBe(2);
    writeFileSync(f.file('config.yaml'), stringify(reordered)); revision++;
    expect(await run).toBe(1); expect(events).toContain('conflict'); expect(writes).toBe(2);
  } finally { stop.abort(); f.close(); }
});

it('watch queries the original receipt when a submission outcome is unknown', async () => {
  const f = fixture(); const stop = new AbortController(); let submitted = ''; let queried = ''; const events: string[] = [];
  const client = { getProjectSettings: async () => null, submitCommand: async (cmd: { commandId: string }) => { submitted = cmd.commandId; throw new Error('lost'); }, getReceipt: async (id: string) => { queried = id; stop.abort(); return { status: 'completed', result: { revision: 1 } }; } } as unknown as HostClient;
  try { writeFileSync(f.file('config.json'), JSON.stringify({ schemaVersion: 2 }));
    expect(await watchProjectConfig({ projectId: 'p', inputFile: f.file('config.json'), client, json: true, signal: stop.signal, io: { stdout: s => events.push(JSON.parse(s).event), stderr: () => {} } })).toBe(0);
    expect(submitted).not.toBe(''); expect(queried).toBe(submitted); expect(events).toContain('synced');
  } finally { stop.abort(); f.close(); }
});
