import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

export type P09Identity = { runId: string; commit: string; tree: string; sourceDirty: boolean; inputDigest: string; lockDigest: string; scopeDigest: string; platform: string; arch: string; nodeVersion: string; npmVersion: string; nodeExecutableDigest: string; npmExecutableDigest: string; harness: null | { runtime: string; cliVersion: string; provider: string; model: string; configVersion: string; businessIdentity: string } };
export type P09Fact =
  | { readonly category: 'sqlite'; readonly source: 'sqlite-readonly'; readonly state: string; readonly attemptId: string }
  | { readonly category: 'git'; readonly source: 'git'; readonly head: string; readonly tree: string; readonly worktree: string; readonly branch?: string }
  | { readonly category: 'host'; readonly source: 'host-receipt'; readonly receiptId: string; readonly status: string }
  | { readonly category: 'process'; readonly source: 'process-probe'; readonly processId: string; readonly stopped: boolean }
  | { readonly category: 'notification'; readonly source: 'delivery-store'; readonly deliveryId: string; readonly status: string }
  | { readonly category: 'usage'; readonly source: 'runtime-usage'; readonly inputTokens: number | 'unknown'; readonly outputTokens: number | 'unknown' };
export type P09Check = { readonly checkId: string; readonly argvDigest: string; readonly startedAt: string; readonly endedAt: string; readonly durationMs: number; readonly exitCode: number | null; readonly signal: string | null; readonly timedOut: boolean; readonly assertions: readonly { readonly id: string; readonly passed: boolean }[]; readonly facts: readonly P09Fact[] };
const digest = (x: string | Buffer) => createHash('sha256').update(x).digest('hex');
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const sha = /^[a-f0-9]{64}$/;
const git = /^[a-f0-9]{40,64}$/;
const safe = (s: unknown): s is string => typeof s === 'string' && id.test(s);
function noLinks(path: string): void {
  let current = resolve(path);
  const temp = resolve(tmpdir());
  if (current === temp || current.startsWith(temp + '/')) current = realpathSync(temp) + current.slice(temp.length);
  for (;;) {
    if (lstatSync(current).isSymbolicLink()) throw new Error('symbolic link');
    const parent = dirname(current); if (parent === current) break; current = parent;
  }
}
function validateIdentity(x: P09Identity): void {
  if (!x || !safe(x.runId) || !git.test(x.commit) || !git.test(x.tree) || typeof x.sourceDirty !== 'boolean' || ![x.inputDigest,x.lockDigest,x.scopeDigest,x.nodeExecutableDigest,x.npmExecutableDigest].every(v => sha.test(v)) || ![x.platform,x.arch].every(safe) || ![x.nodeVersion,x.npmVersion].every(v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v))) throw new Error('invalid identity');
  if (x.harness !== null && (!x.harness || ![x.harness.runtime,x.harness.cliVersion,x.harness.provider,x.harness.model,x.harness.configVersion,x.harness.businessIdentity].every(v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)))) throw new Error('invalid harness identity');
}
function dir(root: string, runId: string): string {
  if (!isAbsolute(root) || !safe(runId)) throw new Error('invalid path');
  noLinks(root); return join(root, runId);
}
function read(path: string): string { noLinks(path); if (!lstatSync(path).isFile()) throw new Error('not a file'); return readFileSync(path, 'utf8'); }
function json(value: unknown): string { return JSON.stringify(value); }
function sameIdentity(root: string, identity: P09Identity): string {
  validateIdentity(identity); const directory = dir(root, identity.runId); noLinks(directory);
  if (read(join(directory, 'identity.json')) !== json(identity)) throw new Error('identity mismatch');
  return directory;
}
export function createP09Run(root: string, identity: P09Identity): void {
  validateIdentity(identity); const directory = dir(root, identity.runId);
  mkdirSync(directory); writeFileSync(join(directory, 'identity.json'), json(identity), { flag: 'wx', mode: 0o600 });
}
const schemas: Record<P09Fact['category'], { source: string; fields: readonly string[] }> = {
  sqlite: { source: 'sqlite-readonly', fields: ['state','attemptId'] }, git: { source: 'git', fields: ['head','tree','worktree'] },
  host: { source: 'host-receipt', fields: ['receiptId','status'] }, process: { source: 'process-probe', fields: ['processId','stopped'] },
  notification: { source: 'delivery-store', fields: ['deliveryId','status'] }, usage: { source: 'runtime-usage', fields: ['inputTokens','outputTokens'] },
};
function validateCheck(c: P09Check): void {
  if (!c || !safe(c.checkId) || !sha.test(c.argvDigest) || !Number.isFinite(Date.parse(c.startedAt)) || !Number.isFinite(Date.parse(c.endedAt)) || Date.parse(c.endedAt) - Date.parse(c.startedAt) !== c.durationMs || c.durationMs < 0 || typeof c.timedOut !== 'boolean' || !((Number.isInteger(c.exitCode) && c.signal === null) || (c.exitCode === null && safe(c.signal))) || !Array.isArray(c.assertions) || !c.assertions.length || c.assertions.some(a => !safe(a.id) || typeof a.passed !== 'boolean') || !Array.isArray(c.facts) || !c.facts.length) throw new Error('invalid check');
  const facts: readonly P09Fact[] = c.facts;
  for (const fact of facts) {
    const spec = schemas[fact.category];
    if (!spec) throw new Error('invalid fact source');
    const fields = fact.category === 'git' && Object.hasOwn(fact, 'branch') ? [...spec.fields, 'branch'] : spec.fields;
    if (fact.source !== spec.source || Object.keys(fact).sort().join(',') !== ['category','source',...fields].sort().join(',')) throw new Error('invalid fact source');
    for (const key of fields) {
      const value: unknown = Reflect.get(fact, key);
      if (!(typeof value === 'boolean' || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) || (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)))) throw new Error('invalid fact');
    }
    if (fact.category === 'process' && typeof fact.stopped !== 'boolean') throw new Error('invalid process fact');
    if (fact.category === 'usage' && ![fact.inputTokens,fact.outputTokens].every(v => v === 'unknown' || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0))) throw new Error('invalid usage');
  }
}
/** Only a small allowlist of machine-readable outcomes is copied; arbitrary output is never published. */
function safeOutput(path: string): string {
  const raw = read(path); if (!raw.trim()) throw new Error('empty output');
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw new Error('empty output');
  const result = Reflect.get(value, 'result');
  return json({ result: ['ok','pass','fail','not_run'].includes(result) ? result : 'unknown' });
}
export function saveP09Check(root: string, identity: P09Identity, check: P09Check, output: string): void {
  const directory = sameIdentity(root, identity); validateCheck(check);
  const content = safeOutput(output); const ref = `${check.checkId}.output.json`;
  const envelope = { identityDigest: digest(json(identity)), check, outputRef: ref, outputDigest: digest(content) };
  writeFileSync(join(directory, ref), content, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(directory, `${check.checkId}.json`), json(envelope), { flag: 'wx', mode: 0o600 });
}
export function verifyP09Run(root: string, identity: P09Identity, checks: readonly string[], categories: readonly P09Fact['category'][]): void {
  const directory = sameIdentity(root, identity); if (identity.sourceDirty || !checks.length || new Set(checks).size !== checks.length || !categories.length) throw new Error('invalid verification scope');
  const found = new Set<string>();
  for (const checkId of checks) {
    if (!safe(checkId)) throw new Error('invalid check id');
    const envelope = JSON.parse(read(join(directory, `${checkId}.json`))) as { identityDigest: string; check: P09Check; outputRef: string; outputDigest: string };
    validateCheck(envelope.check);
    if (envelope.identityDigest !== digest(json(identity)) || envelope.check.checkId !== checkId || envelope.outputRef !== `${checkId}.output.json` || digest(read(join(directory, envelope.outputRef))) !== envelope.outputDigest || envelope.check.exitCode !== 0 || envelope.check.timedOut || envelope.check.assertions.some(a => !a.passed)) throw new Error('invalid evidence');
    for (const fact of envelope.check.facts) found.add(fact.category);
  }
  if (categories.some(c => !Object.hasOwn(schemas,c) || !found.has(c))) throw new Error('missing fact category');
}
/** Capture only actual local tool and repository identity; harness history is supplied explicitly. */
export function captureP09Identity(input: { root: string; inputDigest: string; lockDigest: string; scopeDigest: string; npmExecutable: string; harness: P09Identity['harness']; runId?: string }): P09Identity {
  function command(exe: string, args: string[]): string { const r = spawnSync(exe, args, { cwd: input.root, encoding: 'utf8' }); if (r.status !== 0) throw new Error('identity probe failed'); return r.stdout.trim(); }
  const identity: P09Identity = { runId: input.runId ?? randomUUID(), commit: command('git',['rev-parse','HEAD']), tree: command('git',['rev-parse','HEAD^{tree}']), sourceDirty: command('git',['status','--porcelain']).length > 0, inputDigest: input.inputDigest, lockDigest: input.lockDigest, scopeDigest: input.scopeDigest, platform: process.platform, arch: process.arch, nodeVersion: process.versions.node, npmVersion: command(input.npmExecutable,['--version']), nodeExecutableDigest: digest(readFileSync(process.execPath)), npmExecutableDigest: digest(readFileSync(realpathSync(input.npmExecutable))), harness: input.harness };
  validateIdentity(identity); return identity;
}
