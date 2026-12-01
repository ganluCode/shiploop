/** Phase-only supervised parent/child; all paths come from the owning temporary fixture. */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
const [root, mode, role = 'parent'] = process.argv.slice(2);
writeFileSync(join(root, `${role}.pid`), String(process.pid));
let control;
if (role === 'parent') {
  const { port } = JSON.parse(readFileSync(join(root, 'control-endpoint.json'), 'utf8'));
  control = createConnection({ host: '127.0.0.1', port }, () => control.write('runner-ready\n'));
  control.on('error', () => {}); // The owning Phase fixture records channel loss independently.
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  appendFileSync(join(root, 'deliveries.jsonl'), JSON.stringify({ hash: createHash('sha256').update(Buffer.concat(chunks)).digest('hex') }) + '\n');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), root, mode, 'child'], { stdio: 'ignore' });
  child.unref();
}
process.on('SIGTERM', () => {}); // Require the existing supervisor's bounded escalation.
const timer = setInterval(() => {
  if (role === 'child' && existsSync(join(root, 'stop-child'))) { clearInterval(timer); return; }
  appendFileSync(join(root, `${role}.writes`), 'x');
  if (role !== 'parent' || !existsSync(join(root, 'trigger'))) return;
  if (mode === 'nonzero-exit') process.exit(7);
  if (mode === 'runner-crash') process.kill(process.pid, 'SIGKILL');
  if (mode === 'control-loss' && !existsSync(join(root, 'channel-closed'))) {
    control.destroy(); process.stdout.destroy(); process.stderr.destroy();
    writeFileSync(join(root, 'channel-closed'), 'closed');
  }
}, 10);
