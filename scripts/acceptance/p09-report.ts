import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { P09Identity } from './p09-evidence.ts';

export const P09_REPORT_SCHEMA_VERSION = 1;
export const P09_REPORT_KIND = 'shiploop.p09.harness-compatibility-report';
export const P09_LAYER_IDS = ['code-delivery', 'task-local', 'feature-gate', 'phase-integration', 'live', 'manual'] as const;
export type P09LayerId = typeof P09_LAYER_IDS[number];
export type P09ReportStatus = 'pass' | 'fail' | 'not_run';
export type P09CheckMode = 'offline' | 'live' | 'manual';
export type P09Matrix = {
  readonly node: string; readonly runtime: string; readonly provider: string; readonly model: string;
  readonly cliVersion: string; readonly mode: P09CheckMode;
};
export type P09EvidenceRef = { readonly path: string; readonly sha256: string; readonly category: string };
export type P09ReportCheckInput = {
  readonly checkId: string; readonly category: P09LayerId; readonly status: P09ReportStatus; readonly required: boolean;
  readonly durationMs: number; readonly budget: { readonly limitMs: number; readonly usedMs: number; readonly inputTokens: number | 'unknown'; readonly outputTokens: number | 'unknown'; readonly costUsdMicros: number | 'unknown' };
  readonly matrix: P09Matrix; readonly assertions: readonly { readonly id: string; readonly passed: boolean }[];
  readonly evidence: readonly P09EvidenceRef[]; readonly reason: string | null;
};
export type P09ProductFeatureReport = { readonly path: string; readonly content: string };
export type P09CompatibilityReportInput = {
  readonly identity: P09Identity;
  readonly scope: { readonly name: string; readonly digest: string; readonly selected: readonly string[]; readonly fullRepository: { readonly status: 'pass' | 'not_run'; readonly reason: string } };
  readonly checks: readonly P09ReportCheckInput[];
  readonly layers: Readonly<Record<P09LayerId, { readonly status: P09ReportStatus; readonly reason: string | null }>>;
  readonly productFeatureReport: P09ProductFeatureReport;
  readonly knownGaps: readonly string[];
};
export type P09ReportCheck = P09ReportCheckInput & { readonly status: P09ReportStatus; readonly reason: string | null };
export type P09ReportLayer = { readonly id: P09LayerId; readonly status: P09ReportStatus; readonly counts: { readonly pass: number; readonly fail: number; readonly not_run: number }; readonly checkIds: readonly string[]; readonly reason: string | null };
export type P09ReportFile = { readonly path: string; readonly sha256: string; readonly sizeBytes: number };
export type P09CompatibilityReport = {
  readonly schemaVersion: 1; readonly kind: typeof P09_REPORT_KIND; readonly phase: 'P09'; readonly identity: P09Identity;
  readonly request: P09CompatibilityReportInput; readonly checks: readonly P09ReportCheck[]; readonly layers: readonly P09ReportLayer[];
  readonly counts: { readonly pass: number; readonly fail: number; readonly not_run: number }; readonly conclusion: 'pass' | 'fail'; readonly exitCode: 0 | 1;
  readonly blockingIssues: readonly string[]; readonly knownGaps: readonly string[]; readonly productFeatureReport: { readonly path: string; readonly sha256: string; readonly identity: { readonly projectId: string; readonly featureId: string; readonly taskId: string; readonly runId: string; readonly attemptId: string; readonly testedCommit: string } };
  readonly baseline: { readonly phaseAccepted: false; readonly ownerSignature: 'pending'; readonly note: string }; readonly files: readonly P09ReportFile[];
};

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RELATIVE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const CREDENTIAL = /(?:authorization|auth|token|password|passwd|secret|credential|cookie|api[_-]?key)/i;
const SECRET = /Bearer\s+\S+|(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9._-]{8,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/i;
const fail = (code: string): never => { throw new Error(code); };
const hash = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
}
function digest(value: unknown): string { return hash(canonical(value)); }
function redact(value: unknown, key = ''): unknown {
  if (CREDENTIAL.test(key)) return '<redacted>';
  if (typeof value === 'string') {
    const safe = value.replace(SECRET, '<redacted>');
    return safe.replace(/(?:\/(?:Users|home|private\/tmp|tmp)\/[^\s"'`,;)]*|[A-Za-z]:[\\/][^\s"'`,;)]*|~\/[^\s"'`,;)]*)/g, '<machine-path>');
  }
  if (Array.isArray(value)) return value.map(item => redact(item));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redact(v, k)]));
  return value;
}
function relativeFile(value: unknown): string {
  if (typeof value !== 'string' || !RELATIVE.test(value) || isAbsolute(value) || value.split('/').some(part => part === '.' || part === '..')) fail('unsafe_evidence_path');
  return value;
}
function validateIdentity(identity: P09Identity): void {
  if (!identity || !SAFE_ID.test(identity.runId) || !/^[a-f0-9]{40,64}$/.test(identity.commit) || !/^[a-f0-9]{40,64}$/.test(identity.tree) || !SHA256.test(identity.inputDigest) || !SHA256.test(identity.lockDigest) || !SHA256.test(identity.scopeDigest)) fail('invalid_identity');
  if (!['darwin'].includes(identity.platform) || !identity.nodeVersion || !identity.npmVersion) fail('invalid_identity');
  if (identity.harness !== null && (!SAFE_ID.test(identity.harness.runtime) || !SAFE_ID.test(identity.harness.provider) || !SAFE_ID.test(identity.harness.model) || !SAFE_ID.test(identity.harness.cliVersion))) fail('invalid_harness_identity');
}
function validateProductReport(report: P09ProductFeatureReport, identity: P09Identity): P09CompatibilityReport['productFeatureReport'] {
  relativeFile(report.path);
  if (typeof report.content !== 'string' || report.content.length === 0) fail('product_report_missing');
  let value: unknown;
  try { value = JSON.parse(report.content); } catch { fail('product_report_invalid'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('product_report_invalid');
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== 1 || raw.kind !== 'feature-delivery-report' || typeof raw.projectId !== 'string' || typeof raw.featureId !== 'string' || typeof raw.taskId !== 'string' || typeof raw.runId !== 'string' || typeof raw.attemptId !== 'string' || raw.runId !== identity.runId || raw.testedCommit !== identity.commit) fail('product_report_identity_mismatch');
  return { path: report.path, sha256: hash(report.content), identity: { projectId: raw.projectId, featureId: raw.featureId, taskId: raw.taskId, runId: raw.runId, attemptId: raw.attemptId, testedCommit: raw.testedCommit } };
}
function validateInput(input: P09CompatibilityReportInput): void {
  validateIdentity(input.identity);
  if (!input.scope || !SAFE_ID.test(input.scope.name) || !SHA256.test(input.scope.digest) || input.scope.selected.length === 0 || input.scope.fullRepository.status === 'pass') fail('invalid_scope');
  if (input.checks.length === 0) fail('empty_check_set');
  const ids = new Set<string>();
  for (const check of input.checks) {
    if (!SAFE_ID.test(check.checkId) || ids.has(check.checkId)) fail('duplicate_check'); ids.add(check.checkId);
    if (!P09_LAYER_IDS.includes(check.category) || !['pass', 'fail', 'not_run'].includes(check.status) || typeof check.required !== 'boolean') fail('invalid_check');
    if (!Number.isSafeInteger(check.durationMs) || check.durationMs < 0 || !Number.isSafeInteger(check.budget.limitMs) || check.budget.limitMs <= 0 || check.budget.usedMs < 0 || check.budget.usedMs > check.budget.limitMs) fail('invalid_budget');
    if (!/^[0-9.]+$/.test(check.matrix.node) || !SAFE_ID.test(check.matrix.runtime) || !SAFE_ID.test(check.matrix.provider) || !SAFE_ID.test(check.matrix.model) || !SAFE_ID.test(check.matrix.cliVersion)) fail('invalid_matrix');
    if (!Array.isArray(check.assertions) || check.assertions.length === 0 || check.assertions.some(assertion => !SAFE_ID.test(assertion.id) || typeof assertion.passed !== 'boolean')) fail('empty_assertions');
    if (!Array.isArray(check.evidence) || check.evidence.some(ref => !relativeFile(ref.path) || !SHA256.test(ref.sha256) || !SAFE_ID.test(ref.category))) fail('invalid_evidence');
    if (check.matrix.node !== input.identity.nodeVersion) fail('check_identity_mismatch');
    if (input.identity.harness !== null && (check.matrix.runtime !== input.identity.harness.runtime || check.matrix.provider !== input.identity.harness.provider || check.matrix.model !== input.identity.harness.model || check.matrix.cliVersion !== input.identity.harness.cliVersion)) fail('check_identity_mismatch');
  }
  for (const layer of P09_LAYER_IDS) { const value = input.layers[layer]; if (!value || !['pass', 'fail', 'not_run'].includes(value.status) || (value.reason !== null && typeof value.reason !== 'string')) fail('invalid_layer'); }
  if (!Array.isArray(input.knownGaps) || input.knownGaps.some(gap => typeof gap !== 'string' || gap.length === 0)) fail('invalid_known_gaps');
  validateProductReport(input.productFeatureReport, input.identity);
}
function checkStatus(check: P09ReportCheckInput): { status: P09ReportStatus; reason: string | null } {
  if (check.status === 'not_run') return { status: 'not_run', reason: check.reason ?? 'not_run' };
  if (check.category === 'live' && check.matrix.mode !== 'live') return { status: 'fail', reason: 'live_requires_live_mode' };
  if (check.evidence.length === 0) return { status: 'fail', reason: 'missing_evidence' };
  if (check.assertions.some(assertion => !assertion.passed)) return { status: 'fail', reason: check.reason ?? 'assertion_failed' };
  if (check.budget.usedMs > check.budget.limitMs) return { status: 'fail', reason: 'budget_exceeded' };
  if (check.category === 'live' && check.matrix.mode !== 'live') return { status: 'fail', reason: 'live_requires_live_mode' };
  if (check.category !== 'live' && check.matrix.mode === 'live' && check.status === 'pass') return { status: 'fail', reason: 'live_mode_category_mismatch' };
  return { status: check.status, reason: check.reason };
}
function layerSummary(checks: readonly P09ReportCheck[], input: P09CompatibilityReportInput): P09ReportLayer[] {
  return P09_LAYER_IDS.map(id => {
    const scoped = checks.filter(check => check.category === id && check.required);
    const counts = { pass: scoped.filter(check => check.status === 'pass').length, fail: scoped.filter(check => check.status === 'fail').length, not_run: scoped.filter(check => check.status === 'not_run').length };
    const declared = input.layers[id].status;
    const derived: P09ReportStatus = declared === 'fail' || counts.fail > 0 ? 'fail' : declared === 'not_run' || scoped.length === 0 || counts.not_run > 0 ? 'not_run' : 'pass';
    return { id, status: derived, counts, checkIds: scoped.map(check => check.checkId), reason: input.layers[id].reason };
  });
}
function readProductIdentity(content: string): P09CompatibilityReport['productFeatureReport']['identity'] {
  return validateProductReport({ path: 'product-feature.json', content }, JSON.parse(content) as P09Identity) as never;
}

export function buildP09CompatibilityReport(input: P09CompatibilityReportInput): P09CompatibilityReport {
  const clean = redact(input) as P09CompatibilityReportInput;
  validateInput(clean);
  const checks = clean.checks.map(check => ({ ...check, ...checkStatus(check) }));
  const layers = layerSummary(checks, clean);
  const required = checks.filter(check => check.required);
  const counts = { pass: required.filter(check => check.status === 'pass').length, fail: required.filter(check => check.status === 'fail').length, not_run: required.filter(check => check.status === 'not_run').length };
  const blockingIssues = checks.filter(check => check.required && check.status !== 'pass').map(check => `${check.checkId}:${check.reason ?? check.status}`);
  for (const layer of layers) if (layer.status !== 'pass') blockingIssues.push(`${layer.id}:${layer.status}`);
  if (clean.scope.fullRepository.status !== 'pass') blockingIssues.push('full_repository:not_run');
  if (clean.productFeatureReport.content.length === 0) blockingIssues.push('product_report:missing');
  const product = validateProductReport(clean.productFeatureReport, clean.identity);
  const conclusion = blockingIssues.length === 0 && counts.fail === 0 && counts.not_run === 0 ? 'pass' : 'fail';
  return {
    schemaVersion: 1, kind: P09_REPORT_KIND, phase: 'P09', identity: clean.identity, request: clean, checks, layers, counts,
    conclusion, exitCode: conclusion === 'pass' ? 0 : 1, blockingIssues: [...new Set(blockingIssues)],
    knownGaps: [...new Set([...clean.knownGaps, ...checks.filter(check => check.status === 'not_run').map(check => `${check.checkId}:${check.reason ?? 'not_run'}`)])],
    productFeatureReport: product, baseline: { phaseAccepted: false, ownerSignature: 'pending', note: '离线报告不签署 Phase/Task，也不修改业务状态' }, files: [],
  };
}
export function renderP09Summary(report: P09CompatibilityReport): string {
  const safe = (value: string): string => value.replace(/[|\r\n]/g, ' ');
  return `# P09 Harness compatibility\n\nRun: ${report.identity.runId}\nSHA: ${report.identity.commit}\nNode: ${report.identity.nodeVersion}; Runtime: ${report.identity.harness?.runtime ?? 'unknown'}; Provider/model: ${report.identity.harness ? `${report.identity.harness.provider}/${report.identity.harness.model}` : 'unknown'}\nScope: ${report.request.scope.name}; full repository: ${report.request.scope.fullRepository.status}\n\nConclusion: ${report.conclusion}; exit=${report.exitCode}\nPass: ${report.counts.pass}; fail: ${report.counts.fail}; not_run: ${report.counts.not_run}\n\n| Layer | Status | Pass | Fail | Not run |\n| --- | --- | ---: | ---: | ---: |\n${report.layers.map(layer => `| ${layer.id} | ${layer.status} | ${layer.counts.pass} | ${layer.counts.fail} | ${layer.counts.not_run} |`).join('\n')}\n\n| Check | Matrix | Mode | Status | Duration ms | Usage | Evidence | Reason |\n| --- | --- | --- | --- | ---: | --- | ---: | --- |\n${report.checks.map(check => `| ${check.checkId} | ${check.matrix.node}/${check.matrix.runtime}/${check.matrix.provider}/${check.matrix.model}/${check.matrix.cliVersion} | ${check.matrix.mode} | ${check.status} | ${check.durationMs} | ${JSON.stringify(check.budget)} | ${check.evidence.length} | ${safe(check.reason ?? '')} |`).join('\n')}\n\nBlocking issues:\n${report.blockingIssues.map(item => `- ${safe(item)}`).join('\n') || '- none'}\n\nKnown gaps:\n${report.knownGaps.map(item => `- ${safe(item)}`).join('\n') || '- none'}\n\nBaseline: phaseAccepted=${report.baseline.phaseAccepted}; ownerSignature=${report.baseline.ownerSignature}\n`;
}
function noSymlink(path: string): void {
  let current = resolve(path); const temporary = resolve(tmpdir());
  if (current.startsWith(temporary + sep)) current = realpathSync(temporary) + current.slice(temporary.length);
  while (true) { if (existsSync(current) && lstatSync(current).isSymbolicLink()) fail('directory_symlink'); const parent = dirname(current); if (parent === current) return; current = parent; }
}
function material(root: string, path: string): Buffer { relativeFile(path); const target = join(root, path); noSymlink(target); if (!existsSync(target) || !lstatSync(target).isFile()) fail(`missing_evidence_file:${path}`); const bytes = readFileSync(target); if (bytes.length === 0) fail('empty_evidence_file'); return bytes; }
function filesIn(root: string, prefix = ''): string[] { noSymlink(root); return readdirSync(root, { withFileTypes: true }).flatMap(entry => { if (entry.isSymbolicLink()) fail('directory_symlink'); const path = `${prefix}${entry.name}`; if (entry.isDirectory()) return filesIn(join(root, entry.name), `${path}/`); if (entry.isFile()) return [path]; return fail('invalid_directory_entry'); }).sort(); }
function same(left: unknown, right: unknown): boolean { return digest(left) === digest(right); }
export function verifyP09ReportDirectory(directory: string, expected: P09Identity): { ok: boolean; exitCode: 0 | 1; problems: string[] } {
  try {
    validateIdentity(expected); noSymlink(directory); const report = JSON.parse(readFileSync(join(directory, 'report.json'), 'utf8')) as P09CompatibilityReport;
    if (report.kind !== P09_REPORT_KIND || report.schemaVersion !== 1) fail('report_schema_invalid');
    if (!same(report.identity, expected)) fail('identity_mismatch');
    const rebuilt = buildP09CompatibilityReport(report.request);
    if (!same(report.checks, rebuilt.checks) || !same(report.layers, rebuilt.layers) || !same(report.counts, rebuilt.counts) || report.conclusion !== rebuilt.conclusion || report.exitCode !== rebuilt.exitCode || !same(report.blockingIssues, rebuilt.blockingIssues) || report.productFeatureReport.sha256 !== rebuilt.productFeatureReport.sha256) fail('report_aggregation_mismatch');
    for (const file of report.files) { const bytes = material(directory, file.path); if (hash(bytes) !== file.sha256 || bytes.length !== file.sizeBytes) fail('report_file_digest_mismatch'); }
    const expectedFiles = ['report.json', 'summary.md', ...report.files.map(file => file.path)].sort(); if (!same(filesIn(directory), expectedFiles)) fail('directory_manifest_mismatch');
    if (readFileSync(join(directory, 'summary.md'), 'utf8') !== renderP09Summary(report)) fail('summary_mismatch');
    return { ok: true, exitCode: report.exitCode, problems: [] };
  } catch (error) { return { ok: false, exitCode: 1, problems: [error instanceof Error ? error.message : 'p09_report_verification_failed'] }; }
}
export function writeP09CompatibilityReport(options: { readonly reportRoot: string; readonly sourceDirectory?: string; readonly input: P09CompatibilityReportInput }): { readonly directory: string; readonly report: P09CompatibilityReport; readonly verification: { ok: boolean; exitCode: 0 | 1; problems: string[] }; readonly exitCode: 0 | 1 } {
  if (!isAbsolute(options.reportRoot)) fail('report_root'); mkdirSync(options.reportRoot, { recursive: true, mode: 0o700 });
  const directory = join(options.reportRoot, options.input.identity.runId); try { mkdirSync(directory, { recursive: false, mode: 0o700 }); } catch { fail('run_exists'); }
  const source = options.sourceDirectory ?? process.cwd();
  try {
    const built = buildP09CompatibilityReport(options.input); const paths = [...new Set([...built.checks.flatMap(check => check.evidence.map(ref => ref.path)), built.productFeatureReport.path])].sort(); const files: P09ReportFile[] = [];
    for (const path of paths) { const bytes = material(source, path); const target = join(directory, path); mkdirSync(dirname(target), { recursive: true, mode: 0o700 }); writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 }); files.push({ path, sha256: hash(bytes), sizeBytes: bytes.length }); }
    const report = { ...built, files }; writeFileSync(join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); writeFileSync(join(directory, 'summary.md'), renderP09Summary(report), { flag: 'wx', mode: 0o600 });
    const verification = verifyP09ReportDirectory(directory, options.input.identity); if (!verification.ok) fail('report_readback_failed'); return { directory, report, verification, exitCode: report.exitCode };
  } catch (error) { try { writeFileSync(join(directory, 'diagnostic.json'), `${JSON.stringify({ kind: P09_REPORT_KIND, phaseAccepted: false }, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); } catch { /* preserve original publication failure */ } throw error; }
}
