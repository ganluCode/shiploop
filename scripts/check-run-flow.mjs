import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = resolve(root, 'docs/engineering/run-flow');
const context = { window: {} };
runInNewContext(readFileSync(resolve(directory, 'flow-data.js'), 'utf8'), context);
const data = context.window.SHIPLOOP_RUN_FLOW;
const errors = [], changes = [];
const fail = message => errors.push(message);
const refs = (items, owner) => {
  if (!Array.isArray(items) || !items.length) return fail(`${owner}: missing source references`);
  for (const id of items) if (!data.sources[id]) fail(`${owner}: unknown source ${id}`);
};
const files = {};
for (const [id, source] of Object.entries(data.sources)) {
  const path = resolve(root, source.path);
  if (relative(root, path).startsWith('..')) { fail(`${id}: source outside repository`); continue; }
  if (!existsSync(path)) { fail(`${id}: missing source ${source.path}`); continue; }
  const bytes = readFileSync(path), content = bytes.toString('utf8');
  const offset = content.indexOf(source.anchor);
  if (offset < 0) { fail(`${id}: missing source anchor ${JSON.stringify(source.anchor)}`); continue; }
  files[id] = { path: source.path, line: content.slice(0, offset).split('\n').length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
}
for (const [id, gate] of Object.entries(data.gates)) {
  refs(gate.refs, `gate ${id}`);
  if (!gate.inputs?.length || !gate.pass?.length || !gate.failures?.length) fail(`gate ${id}: inputs and both outcomes required`);
  const codes = new Set();
  for (const reason of gate.failures) {
    for (const key of ['code', 'title', 'when', 'effect', 'action']) if (!reason[key]) fail(`gate ${id}: reason missing ${key}`);
    if (codes.has(reason.code)) fail(`gate ${id}: duplicate reason ${reason.code}`);
    codes.add(reason.code);
    if (reason.view && !data.views[reason.view]) fail(`gate ${id}: unknown reason target ${reason.view}`);
  }
}
function checkView(view) {
  const ids = new Set();
  for (const n of view.nodes) {
    if (ids.has(n.id)) fail(`view ${view.id}: duplicate node ${n.id}`); ids.add(n.id);
    if (n.view && !data.views[n.view]) fail(`view ${view.id}: unknown child view ${n.view}`);
    if (n.gate && !data.gates[n.gate]) fail(`view ${view.id}: unknown gate ${n.gate}`);
    if (!n.gate && n.refs) refs(n.refs, `${view.id}.${n.id}`);
    if (view.id !== 'overview' && !n.gate && !n.refs?.length) fail(`${view.id}.${n.id}: no evidence source`);
  }
  for (const n of view.nodes) if (n.next && !ids.has(n.next)) fail(`${view.id}.${n.id}: unknown next ${n.next}`);
  for (const n of view.nodes) if (n.failNext && !ids.has(n.failNext)) fail(`${view.id}.${n.id}: unknown failure target ${n.failNext}`);
  for (const e of view.edges) if (!ids.has(e.from) || !ids.has(e.to)) fail(`${view.id}: dangling edge ${e.from} -> ${e.to}`);
  for (const n of view.nodes.filter(n => n.gate)) {
    const forward = view.edges.filter(e => e.from === n.id);
    if (forward.length !== 1 || forward[0].outcome !== 'pass') fail(`${view.id}.${n.id}: one explicit pass edge expected; failure opens reason routing`);
  }
}
Object.values(data.views).forEach(checkView);
for (const mode of ['single', 'serial', 'parallel']) checkView(data.overview(mode));
for (const id of data.navigation) if (!data.views[id]) fail(`unknown navigation view ${id}`);
for (const issue of data.issues) if (!data.views[issue.view]?.nodes.some(n => n.gate === issue.gate)) fail(`issue target missing: ${issue.title}`);
// Keep public rejection coverage exact, even when a new backend reason is added.
for (const [gateId, sourceId, constant] of [
  ['resume', 'resumeReasons', 'EXECUTION_RESUME_REJECTED_REASONS'],
  ['retry-final', 'retryReasons', 'FINALIZATION_RETRY_REJECTED_REASONS'],
]) {
  const content = readFileSync(resolve(root, data.sources[sourceId].path), 'utf8');
  const start = content.indexOf(`export const ${constant} = [`), end = content.indexOf('] as const', start);
  if (start < 0 || end < 0) { fail(`cannot parse ${constant}`); continue; }
  const expected = [...content.slice(start, end).matchAll(/^\s*'([a-z_]+)'/gm)].map(match => match[1]);
  const actual = data.gates[gateId].failures.map(reason => reason.code);
  for (const reason of expected) if (!actual.includes(reason)) fail(`${gateId}: undocumented rejection ${reason}`);
  for (const reason of actual) if (!expected.includes(reason)) fail(`${gateId}: unsupported rejection ${reason}`);
}
const args = process.argv.slice(2);
if (args.some(arg => !['--check', '--record-reviewed'].includes(arg))) fail('usage: node scripts/check-run-flow.mjs [--check | --record-reviewed]');
const record = args.includes('--record-reviewed');
const snapshotPath = resolve(directory, 'source-snapshot.js');
if (!record && existsSync(snapshotPath)) {
  const saved = { window: {} }; runInNewContext(readFileSync(snapshotPath, 'utf8'), saved);
  const snapshot = saved.window.SHIPLOOP_RUN_SNAPSHOT;
  if (snapshot.reviewedAt !== data.reviewedAt) fail('review date differs between data and source snapshot');
  for (const [id, file] of Object.entries(files)) {
    const previous = snapshot.files[id];
    if (previous?.sha256 !== file.sha256 || previous?.line !== file.line || previous?.path !== file.path) changes.push(id);
  }
  for (const id of Object.keys(snapshot.files)) if (!files[id]) changes.push(id);
} else if (!record) fail('missing source snapshot; audit source, then use --record-reviewed');
if (errors.length || changes.length) {
  errors.forEach(error => console.error(`FAIL ${error}`));
  changes.forEach(id => console.error(`STALE ${id}: ${data.sources[id]?.path ?? 'removed source'}; review affected gates before recording`));
  process.exitCode = 1;
} else {
  if (record) {
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const sourcePaths = [...new Set(Object.values(data.sources).map(source => source.path))];
    const changedPaths = execFileSync('git', ['diff', '--name-only', 'HEAD', '--', ...sourcePaths], { cwd: root, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    const snapshot = { reviewedAt: data.reviewedAt, revision, dirty: changedPaths.length > 0, changedPaths, files };
    writeFileSync(snapshotPath, `// Generated after source review. Do not edit hashes manually.\nwindow.SHIPLOOP_RUN_SNAPSHOT = ${JSON.stringify(snapshot, null, 2)};\n`);
    console.log(`Recorded reviewed source snapshot (${Object.keys(files).length} sources; ${changedPaths.length} modified paths).`);
  }
  console.log(`PASS ${Object.keys(data.views).length} layers, ${Object.keys(data.gates).length} gates, ${Object.values(data.gates).reduce((n, gate) => n + gate.failures.length, 0)} reasons; resume/retry-final enums fully covered.`);
}
