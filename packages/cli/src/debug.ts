import { connectToHost, resolveConnectDataRoot } from 'shiploop-host';

const HELP = `shiploop debug on [--project <projectId>] [--data-root <path>] [--json]
shiploop debug off|status [--data-root <path>] [--json]
shiploop debug logs [--batch <batchId> | --run <runId>] [--task <taskId>] [--after <cursor>] [--observation-after <eventId>] [--limit 1..200] [--follow] [--json]
Operational diagnostics only. Default logs target: Host. --follow only observes; Ctrl+C does not stop execution.
Configuration is Host-local and takes effect immediately; it does not alter plans, authorization or budgets.
`;
export function parseDebugArgs(args: readonly string[]) {
  if (args[0] !== 'debug' || !['on', 'off', 'status', 'logs'].includes(args[1] ?? '')) throw new Error('debug_input_invalid');
  const action = args[1] as 'on' | 'off' | 'status' | 'logs', flags = new Map<string, string | boolean>();
  for (let i = 2; i < args.length; i++) {
    const key = args[i]!;
    if (!['--project', '--batch', '--run', '--task', '--after', '--observation-after', '--limit', '--data-root', '--json', '--follow'].includes(key) || flags.has(key)) throw new Error('debug_input_invalid');
    if (['--json', '--follow'].includes(key)) flags.set(key, true);
    else { const value = args[++i]; if (!value || value.startsWith('--')) throw new Error('debug_input_invalid'); flags.set(key, value); }
  }
  for (const key of ['--project', '--batch', '--run', '--task']) if (flags.has(key) && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(String(flags.get(key)))) throw new Error('debug_input_invalid');
  if (flags.has('--project') && action !== 'on' || flags.has('--batch') && flags.has('--run')) throw new Error('debug_input_invalid');
  if (flags.has('--observation-after') && (!flags.has('--run') || !/^runobs_v1_[0-9a-f]{64}$/.test(String(flags.get('--observation-after'))))) throw new Error('debug_input_invalid');
  if (action !== 'logs' && ['--batch', '--run', '--task', '--after', '--observation-after', '--limit', '--follow'].some(key => flags.has(key))) throw new Error('debug_input_invalid');
  const integer = (key: string, fallback: number) => {
    if (!flags.has(key)) return fallback;
    const value = String(flags.get(key)); if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('debug_input_invalid'); return Number(value);
  };
  const limit = integer('--limit', 100), after = integer('--after', 0);
  if (limit < 1 || limit > 200) throw new Error('debug_input_invalid');
  const dataRoot = flags.get('--data-root') as string | undefined;
  if (dataRoot && (!dataRoot.startsWith('/') || dataRoot === '/')) throw new Error('debug_input_invalid');
  return { action, dataRoot, json: flags.has('--json'), follow: flags.has('--follow'),
    projectId: flags.get('--project') as string | undefined, batchId: flags.get('--batch') as string | undefined,
    runId: flags.get('--run') as string | undefined, taskId: flags.get('--task') as string | undefined,
    observationAfter: flags.get('--observation-after') as string | undefined, after, limit };
}

export async function runDebugCli(options: { args: readonly string[]; userHomeDir?: string;
  io: { stdout(text: string): void; stderr(text: string): void }; signal?: AbortSignal }): Promise<{ exitCode: number }> {
  if (options.args.length === 1 || options.args.includes('--help')) { options.io.stdout(HELP); return { exitCode: 0 }; }
  let parsed: ReturnType<typeof parseDebugArgs>;
  try { parsed = parseDebugArgs(options.args); } catch { options.io.stderr('shiploop: debug_input_invalid\n' + HELP); return { exitCode: 2 }; }
  const command = `debug.${parsed.action}`;
  let client: Awaited<ReturnType<typeof connectToHost>> | undefined;
  const emit = (result: unknown) => options.io.stdout(JSON.stringify({ ok: true, command, result }) + '\n');
  try {
    const root = resolveConnectDataRoot(parsed.dataRoot ? { dataRoot: parsed.dataRoot } : options.userHomeDir ? { userHomeDir: options.userHomeDir } : {});
    client = await connectToHost({ canonicalRoot: root.canonicalRoot });
    if (parsed.action === 'on' || parsed.action === 'off') emit(await client.configureDebug({ enabled: parsed.action === 'on', ...(parsed.projectId ? { projectId: parsed.projectId } : {}) }));
    else if (parsed.action === 'status') emit(await client.debugStatus());
    else {
      let after = parsed.after;
      do {
        const page = await client.debugLogs({ ...(parsed.batchId ? { batchId: parsed.batchId } : {}),
          ...(parsed.runId ? { runId: parsed.runId } : {}), ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
          ...(parsed.observationAfter ? { observationAfter: parsed.observationAfter } : {}), after, limit: parsed.limit });
        if (parsed.json) emit(page);
        else {
          for (const row of page.records) options.io.stdout(`${row.time} ${row.taskCode ?? row.featureCode ?? row.runId ?? 'host'} | ${row.event} ${row.phase}`
            + ` | ${JSON.stringify({ ...row.facts, ...(row.error ? { error: row.error } : {}), ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }) })}\n`);
          if (page.observation) {
            const summary = page.observation;
            options.io.stdout(`diagnostic Run ${summary.runId} | ${summary.state} | ${summary.completeness} | source=${summary.source} | next=${summary.nextActions.join(',')}\n`);
            for (const branch of summary.branches) options.io.stdout(`  ${branch.taskId} | ${branch.status} | last=${branch.lastSucceeded.join(',') || 'unknown'} | active=${branch.active.join(',') || 'unknown'}\n`);
            for (const node of summary.nodes) options.io.stdout(`  ${node.eventId} | ${node.taskId ?? 'run'} | ${node.node} | ${node.status} | ${node.source.kind}\n`);
            if (summary.gaps.length) options.io.stdout(`  gaps: ${summary.gaps.join(', ')}\n`);
            if (summary.observationTruncated) options.io.stdout(`  observation-after: ${summary.observationCursor}\n`);
          }
          if (page.oldestSequence !== null && after > 0 && after < page.oldestSequence) options.io.stderr('shiploop: debug_history_rotated\n');
        }
        after = page.cursor;
        if (!parsed.follow) break;
        if (page.truncated) continue;
        await new Promise<void>(resolve => {
          const stop = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', stop); resolve(); };
          const timer = setTimeout(stop, 1500); options.signal?.addEventListener('abort', stop, { once: true });
          if (options.signal?.aborted) stop();
        });
      } while (!options.signal?.aborted);
    }
    return { exitCode: options.signal?.aborted ? 4 : 0 };
  } catch (error) {
    const e = error as { code?: string };
    const code = typeof e?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(e.code) ? e.code : 'debug_unavailable';
    if (parsed.json) options.io.stdout(JSON.stringify({ ok: false, command, error: { code } }) + '\n');
    else options.io.stderr(`shiploop: ${code}\n`);
    return { exitCode: ['unreachable', 'host_not_found'].includes(code) ? 3 : 1 };
  } finally { client?.close(); }
}
