/** Phase-only script. Files and messages are rendezvous observations, never stop proof. */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const [root, role = 'parent'] = process.argv.slice(2);
process.on('SIGTERM', () => appendFileSync(join(root, `${role}.signals`), 'SIGTERM ignored\n'));
writeFileSync(join(root, `${role}.pid`), String(process.pid));
if (role === 'parent') {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), root, 'child'], { stdio: 'ignore' });
  child.unref();
}
const tick = () => {
  appendFileSync(join(root, `${role}.writes`), 'x');
  writeFileSync(join(root, `${role}.ready`), 'writing');
  if (role === 'parent' && existsSync(join(root, 'kill-runner'))) process.kill(process.pid, 'SIGKILL');
};
tick(); setInterval(tick, 10);
