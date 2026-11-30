/** Phase-only synthetic CLI and same-group controlled tool. No credentials/model/network beyond private loopback. */
import { appendFileSync, existsSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { runFaultProtocol } from './protocol.mjs';

const faultModes = new Set(['replay-starting', 'replay-ended', 'receipt-lost', 'host-restart', 'digest-conflict',
  'timeout', 'duplicate-cancel', 'nonzero-exit', 'cli-crash', 'output-truncated', 'result-tool-alive', 'identity-probe-failed', 'resource-verification-failed',
  'hook-disconnected', 'hook-malformed', 'workspace-binding-drift', 'permission-revoked', 'lease-lost', 'source-edit', 'late-generation',
  'new', 'authorized-new-fallback', 'required-unavailable', 'bad-archive', 'old-writer', 'unknown-stop', 'fake-authorized-resume']);
export function validateManifest(m) {
  if (!m || m.protocol !== 'claude-fake-v1' || !isAbsolute(m.root) || !isAbsolute(m.cwd)
    || !Number.isSafeInteger(m.budgetMs) || m.budgetMs < 100 || m.budgetMs > 60000
    || !Number.isSafeInteger(m.hookPort) || m.hookPort < 1 || m.hookPort > 65535
    || typeof m.hookToken !== 'string' || !/^[a-f0-9]{64}$/.test(m.hookToken)
    || !faultModes.has(m.scenario) || typeof m.nativeSessionId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(m.nativeSessionId)
    || !resolve(m.root).startsWith(resolve(m.cwd) + '/')) throw Error('invalid_fault_manifest');
  for (const name of ['promptPath', 'projectRulesPath']) {
    if (typeof m[name] !== 'string' || !resolve(m[name]).startsWith(resolve(m.cwd) + '/')) throw Error('manifest_path_outside_workspace');
  }
  return Object.freeze({ ...m });
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function main(manifestPath, role = 'cli') {
  const m = validateManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
  if (realpathSync(process.cwd()) !== realpathSync(m.cwd)) throw Error('cwd_drift');
  if (!realpathSync(m.root).startsWith(realpathSync(m.cwd) + '/')) throw Error('fault_root_escape');
  const until = async (test, name) => {
    const deadline = Date.now() + m.budgetMs;
    while (!test()) { if (Date.now() >= deadline) throw Error(`barrier_timeout:${name}`); await delay(10); }
  };
  const marker = (name, value) => writeFileSync(join(m.root, name), JSON.stringify(value), { mode: 0o600 });
  if (role === 'tool') {
    process.on('SIGTERM', () => {}); // Exercise existing bounded escalation, never implement a second supervisor.
    appendFileSync(join(m.root, 'tool.writes'), 'x');
    marker('tool.ready', { pid: process.pid, parent: process.ppid });
    const timer = setInterval(() => appendFileSync(join(m.root, 'tool.writes'), 'x'), 10);
    try { await until(() => existsSync(join(m.root, 'tool.release')), 'tool.release'); }
    finally { clearInterval(timer); }
    return;
  }
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) { size += chunk.length; if (size > 65536) throw Error('input_overflow'); chunks.push(chunk); }
  const input = Buffer.concat(chunks);
  if (!input.equals(readFileSync(m.promptPath))) throw Error('prompt_drift');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  appendFileSync(join(m.root, 'launches.jsonl'), JSON.stringify({ pid: process.pid, promptHash: sha(input), rulesHash: sha(readFileSync(m.projectRulesPath)) }) + '\n', { mode: 0o600 });
  const hook = async () => new Promise((resolve, reject) => {
    const q = request({ hostname: '127.0.0.1', port: m.hookPort, method: 'POST', path: '/', headers: { authorization: `Bearer ${m.hookToken}` } }, response => {
      let body = ''; response.on('data', chunk => { body += chunk; if (body.length > 65536) q.destroy(Error('hook_overflow')); });
      response.on('end', () => { try { resolve(JSON.parse(body).hookSpecificOutput.permissionDecision); } catch { reject(Error('hook_parse_failed')); } });
      response.on('error', reject);
    });
    q.on('error', reject); q.setTimeout(2000, () => q.destroy(Error('hook_disconnected')));
    q.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: `call-${++hookIndex}`, session_id: m.nativeSessionId,
      cwd: process.cwd(), transcript_path: 'unused', tool_input: { command: [process.execPath, fileURLToPath(import.meta.url), manifestPath, 'tool'].map(value => JSON.stringify(value)).join(' ') } }));
  });
  let hookIndex = 0;
  await runFaultProtocol(m.scenario, {
    nativeSessionId: m.nativeSessionId,
    emit: value => process.stdout.write(JSON.stringify(value) + '\n'),
    barrier: async name => {
      if (name === 'tool-running') await until(() => existsSync(join(m.root, 'tool.ready')), 'actual-tool-running');
      marker(name + '.arrived', { pid: process.pid });
      await until(() => existsSync(join(m.root, name + '.release')), name);
    },
    hook,
    startTool: async () => {
      const tool = spawn(process.execPath, [fileURLToPath(import.meta.url), manifestPath, 'tool'], { cwd: m.cwd, env: {}, stdio: 'ignore' });
      // Same process group remains owned by CommandProcessPort even if CLI exits.
      const started = new Promise((resolve, reject) => { tool.once('spawn', resolve); tool.once('error', reject); });
      await started; tool.unref();
    },
    waitTool: async () => { marker('tool.release', {}); await until(() => !existsSync(join(m.root, 'hold-completion')), 'completion'); },
    fault: async name => {
      marker('fault.triggered', { name });
      if (name === 'nonzero-exit') process.exitCode = 7;
      else if (name === 'cli-crash') process.kill(process.pid, 'SIGKILL');
      else if (name === 'output-truncated') process.stdout.write('{"type":"result","subtype":');
      else if (name === 'hook-disconnected' || name === 'hook-malformed') await hook();
      else if (name === 'timeout' || name === 'duplicate-cancel') await until(() => existsSync(join(m.root, 'never-release')), name);
      // result-first/probe failures return while the same-group child keeps writing.
    },
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2], process.argv[3]).catch(error => { process.stderr.write(String(error.message) + '\n'); process.exitCode = 9; });
}
