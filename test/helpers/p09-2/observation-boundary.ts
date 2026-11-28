/** Test-only fault injection at the actual filesystem/serialization boundaries used by Host.
 * Never imported by production. Only logs/batches and detached progress records are eligible.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import type { ResilienceScenario } from './resilience-plan.ts';

export function installObservationBoundary(dataRoot: string, scenario: ResilienceScenario) {
  const original = { open: fs.openSync, write: fs.writeSync, close: fs.closeSync, rename: fs.renameSync, stringify: JSON.stringify };
  const fds = new Map<number, string>();
  const directory = join(dataRoot, 'logs', 'batches') + '/';
  const receipts: { boundary: string; observed: boolean; eventId?: string; sequence?: number; path?: string }[] = [];
  let armed = false, fired = false, finishedSeen = false, lastNode: Record<string, unknown> | undefined;
  const record = (extra: { eventId?: string; sequence?: number; path?: string } = {}) => {
    const receipt = { boundary: scenario.boundary, observed: true, ...extra };
    receipts.push(receipt);
    fs.writeFileSync(join(dataRoot, 'resilience-boundary.json'), original.stringify(receipt));
  };
  const crash = () => {
    record({ ...(typeof lastNode?.eventId === 'string' ? { eventId: lastNode.eventId } : {}),
      ...(typeof lastNode?.sequence === 'number' ? { sequence: lastNode.sequence } : {}) });
    // Synchronous stop makes the parent-owned SIGKILL land at this exact boundary.
    process.kill(process.pid, 'SIGSTOP');
    throw Error('crash_boundary_resumed_without_kill');
  };
  fs.openSync = ((path: fs.PathLike, ...args: unknown[]) => {
    const fd = (original.open as (...args: unknown[]) => number)(path, ...args);
    const flags = args[0];
    const writable = typeof flags === 'number' ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0
      : typeof flags === 'string' && /[wa+]/.test(flags);
    if (writable && String(path).startsWith(directory)) fds.set(fd, String(path));
    return fd;
  }) as typeof fs.openSync;
  fs.writeSync = ((fd: number, buffer: unknown, ...args: unknown[]) => {
    const path = fds.get(fd);
    const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
    let node: Record<string, unknown> | undefined;
    if (path?.endsWith('.jsonl')) {
      try { node = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON output is not a node */ }
    }
    if (node?.eventId) lastNode = node;
    if (node?.event === 'execution.progress.run_finished') finishedSeen = true;
    if (armed && !fired && node?.eventId && scenario.boundary === 'node-write') {
      fired = true; record({ eventId: String(node.eventId) }); throw Error('controlled_node_write_failure');
    }
    if (armed && !fired && scenario.boundary === 'before-node' && node?.event === 'execution.progress.run_finished') {
      fired = true; crash();
    }
    return (original.write as (...args: unknown[]) => number)(fd, buffer, ...args);
  }) as typeof fs.writeSync;
  fs.closeSync = ((fd: number) => {
    const path = fds.get(fd); fds.delete(fd); original.close(fd);
    if (armed && !fired && scenario.boundary === 'close' && path?.endsWith('.jsonl') && lastNode?.eventId) {
      fired = true; record({ eventId: String(lastNode.eventId) }); throw Error('controlled_node_close_failure');
    }
  }) as typeof fs.closeSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    const path = String(to);
    if (armed && !fired && path === directory + '.cursor' && scenario.boundary === 'cursor') {
      fired = true; record({ path: '.cursor' }); throw Error('controlled_cursor_failure');
    }
    if (armed && !fired && lastNode?.event === 'execution.progress.run_finished' && path === directory + '.cursor'
      && scenario.boundary === 'before-cursor') { fired = true; crash(); }
    if (armed && !fired && finishedSeen && path === directory + '.notification-cursor.json' && scenario.boundary === 'notification-receipt') {
      fired = true; crash();
    }
    return original.rename(from, to);
  }) as typeof fs.renameSync;
  JSON.stringify = ((value: unknown, ...args: unknown[]) => {
    if (armed && !fired && scenario.boundary === 'serialization' && value && typeof value === 'object') {
      const v = value as Record<string, unknown>;
      if (typeof v.event === 'string' && v.event.startsWith('execution.progress.') && typeof v.eventId === 'string') {
        fired = true; record({ eventId: v.eventId }); throw Error('controlled_node_serialization_failure');
      }
    }
    return (original.stringify as (...args: unknown[]) => string | undefined)(value, ...args);
  }) as typeof JSON.stringify;
  syncBuiltinESMExports();
  return {
    arm() { armed = true; },
    inspect: () => ({ armed, fired, receipts: [...receipts] }),
    restore() {
      fs.openSync = original.open; fs.writeSync = original.write; fs.closeSync = original.close; fs.renameSync = original.rename;
      JSON.stringify = original.stringify; syncBuiltinESMExports();
    },
  };
}
