#!/usr/bin/env node
/** Protocol-test substitute for Codex CLI. Never invokes a model or reads credentials. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const [mode = 'normal', marker = 'codex-marker'] = process.argv.slice(2);
const allowed = new Set(['PATH', 'CODEX_FAKE_MODE']);
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key)));
const chunks = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const prompt = Buffer.concat(chunks);
const digest = createHash('sha256').update(prompt).digest('hex');
const report = { cwd: process.cwd(), environment, promptSha256: digest, promptBytes: prompt.byteLength };
const reportPath = process.env.CODEX_FAKE_REPORT;
if (reportPath) writeFileSync(reportPath, JSON.stringify(report) + '\n', { mode: 0o600 });
if (mode === 'auth-failure') process.exitCode = 17;
if (mode === 'sandbox-rejected') process.exitCode = 18;
if (mode === 'nonzero') process.exitCode = 19;
if (mode === 'sensitive') process.stderr.write(`prompt=${prompt.toString()} secret=${process.env.CODEX_FAKE_SECRET ?? ''}\n`);
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'fake-native-session' }) + '\n');
process.stdout.write(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', id: 'fake-tool-1' } }) + '\n');
if (mode !== 'missing-terminal') {
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', id: 'fake-message-1', text: 'fake protocol reply' } }) + '\n');
  if (mode !== 'missing-usage') process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } }) + '\n');
}
if (marker && existsSync(process.cwd())) appendFileSync(join(process.cwd(), marker), 'approved\n', { mode: 0o600 });
