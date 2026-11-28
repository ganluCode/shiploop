import { constants, existsSync, lstatSync, openSync, readFileSync, closeSync } from 'node:fs';
import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { createPinoStructuredLogger } from '../logging/pino-structured-log.js';
import { debugEvent, debugFacts, debugScopeFrom, debugSpan, runWithDebug } from '../../application/execution-debug.js';
import type { DebugConfiguration, DebugPage, DebugRecord, DebugScope, DebugSink, ExecutionDebug } from '../../ports/execution-debug.js';

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
function validateConfig(value: unknown): DebugConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('debug_config_invalid');
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(key => !['enabled', 'projectId'].includes(key)) || typeof v.enabled !== 'boolean'
    || v.projectId !== undefined && !validId(v.projectId)) throw new Error('debug_config_invalid');
  return { enabled: v.enabled, ...(v.projectId ? { projectId: v.projectId as string } : {}) };
}
async function directory(path: string) {
  if (!existsSync(path)) await mkdir(path, { mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('debug_directory_invalid');
}
function regular(path: string) {
  if (existsSync(path)) { const info = lstatSync(path); if (!info.isFile() || info.isSymbolicLink()) throw new Error('debug_file_invalid'); }
}
const defaultLimits = { maxFileBytes: 20 * 1024 * 1024, maxFiles: 5, maxTotalBytes: 500 * 1024 * 1024, retentionDays: 7 };

/** No filesystem work while disabled; bounded asynchronous writes outside SQLite transactions. */
export function createExecutionDebug(options: { dataRoot: string; hostInstanceId?: string; sourceRevision?: string;
  maxFileBytes?: number; maxFiles?: number; maxTotalBytes?: number; retentionDays?: number;
  enrich?: (scope: DebugScope) => DebugScope; taskBatches?: (taskId: string) => readonly string[];
  runObservations?: (runId: string, after?: string) => Promise<NonNullable<DebugPage['observation']>> }): ExecutionDebug {
  const limits = { ...defaultLimits, ...Object.fromEntries(Object.entries(options).filter(([key, value]) => key in defaultLimits && value !== undefined)) } as typeof defaultLimits;
  for (const value of Object.values(limits)) if (!Number.isSafeInteger(value) || value < 1) throw new Error('debug_limits_invalid');
  const logsRoot = join(options.dataRoot, 'logs'), logRoot = join(logsRoot, 'debug');
  const hostRoot = join(options.dataRoot, 'host'), configPath = join(hostRoot, 'debug.json');
  let config: DebugConfiguration = { enabled: false }, writeFailures = 0, dropped = 0, lastError: string | null = null;
  let sequence = Date.now() * 1000, closed = false;
  const active = new Map<string, DebugScope & { event: string; spanId: string; started: number }>();
  const waits = new Map<string, { signature: string; at: number; repeats: number }>();
  if (existsSync(configPath)) {
    try {
      if (lstatSync(hostRoot).isSymbolicLink()) throw new Error('debug_directory_invalid');
      regular(configPath); const fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (lstatSync(configPath).size > 4096) throw new Error('debug_config_invalid');
        config = validateConfig(JSON.parse(readFileSync(fd, 'utf8')));
      } finally { closeSync(fd); }
    } catch { lastError = 'debug_config_invalid'; writeFailures++; }
  }
  const failure = () => { writeFailures++; lastError = 'debug_write_failed'; };
  async function prune() {
    const files = (await readdir(logRoot)).filter(name => /^(?:host|[A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl(?:\.\d+)?$/.test(name));
    const inventory = await Promise.all(files.map(async name => {
      const path = join(logRoot, name); regular(path); const info = await stat(path);
      return { path, size: info.size, time: info.mtimeMs };
    }));
    let total = inventory.reduce((sum, file) => sum + file.size, 0);
    for (const file of inventory.sort((a, b) => a.time - b.time)) {
      if (total <= limits.maxTotalBytes && Date.now() - file.time <= limits.retentionDays * 86400000) continue;
      await unlink(file.path); total -= file.size;
    }
  }
  async function append(item: { file: string; line: string }) {
    await directory(logsRoot); await directory(logRoot);
    const path = join(logRoot, item.file + '.jsonl'); regular(path);
    let separator = '';
    if (existsSync(path)) {
      const previous = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await previous.stat();
        if (!info.isFile()) throw new Error('debug_file_invalid');
        if (info.size) {
          const tail = Buffer.alloc(1); await previous.read(tail, 0, 1, info.size - 1);
          // A crash may have left a partial last line. Delimit it before appending.
          if (tail[0] !== 10) separator = '\n';
        }
      } finally { await previous.close(); }
    }
    if (existsSync(path) && (await stat(path)).size + Buffer.byteLength(separator + item.line) > limits.maxFileBytes) {
      const oldest = path + '.' + (limits.maxFiles - 1);
      regular(oldest); if (existsSync(oldest) && limits.maxFiles > 1) await unlink(oldest);
      for (let i = limits.maxFiles - 2; i >= 1; i--) {
        regular(path + '.' + i); regular(path + '.' + (i + 1));
        if (existsSync(path + '.' + i)) await rename(path + '.' + i, path + '.' + (i + 1));
      }
      if (limits.maxFiles === 1) await unlink(path); else { regular(path + '.1'); await rename(path, path + '.1'); }
      separator = '';
    }
    const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { if (!(await file.stat()).isFile()) throw new Error('debug_file_invalid'); await file.writeFile(separator + item.line); }
    finally { await file.close(); }
    await prune();
  }
  // Pino owns the only bounded queue; the destination reuses the managed file
  // writer and contains each filesystem failure so later records can still write.
  const output = createPinoStructuredLogger({ level: 'debug', debugCompatibility: true,
    maxRecords: 1024, maxBytes: 1024 * 16384,
    destination: new Writable({ write(chunk: Buffer, _encoding, done) {
      const line = chunk.toString('utf8');
      if (Buffer.byteLength(line) > Math.min(limits.maxFileBytes, 16384)) { dropped++; done(); return; }
      const record = JSON.parse(line) as DebugRecord;
      void append({ file: validId(record.batchId) ? record.batchId : 'host', line }).then(() => done(), () => { failure(); done(); });
    } }),
  });
  const sink: DebugSink = {
    enabled: scope => !closed && config.enabled && (!config.projectId || !scope.projectId || scope.projectId === config.projectId),
    emit(scope, record) {
      try {
        if (!sink.enabled(scope) || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,160}$/.test(record.event)) return;
        const resolved = debugScopeFrom({ ...options.enrich?.(scope), ...scope });
        if (!sink.enabled(resolved)) return;
        if (record.spanId) {
          if (record.phase === 'start' && active.size < 512) active.set(record.spanId, { ...resolved, event: record.event, spanId: record.spanId, started: Date.now() });
          else if (record.phase !== 'start') active.delete(record.spanId);
        }
        const key = JSON.stringify([resolved.projectId, resolved.batchId, resolved.runId, resolved.taskId, resolved.attemptId, record.event]);
        let repeats = 0;
        if (record.phase === 'decision') {
          const signature = JSON.stringify(record.facts), before = waits.get(key);
          if (before && before.signature === signature && Date.now() - before.at < 30000) { before.repeats++; return; }
          repeats = before?.repeats ?? 0;
          waits.set(key, { signature, at: Date.now(), repeats: 0 });
          if (waits.size > 1024) waits.delete(waits.keys().next().value!);
        }
        sequence = Math.max(sequence + 1, Date.now() * 1000);
        output.logger.log(record.phase === 'error' ? 'error' : 'debug', record.event, {
          hostInstanceId: options.hostInstanceId ?? 'standalone', sourceRevision: options.sourceRevision ?? 'unknown',
          ...resolved, ...record, sequence, ...(repeats ? { facts: { ...record.facts, repeatCount: repeats } } : {}),
        });
      } catch { failure(); }
    },
  };
  const service: ExecutionDebug = {
    run: (scope, work) => runWithDebug(sink, scope, work),
    instrument(stage, target) {
      const cache = new Map<PropertyKey, unknown>();
      // Some ports are frozen. A separate facade preserves their invariants and
      // leaves the original service untouched while forwarding live getters.
      return new Proxy({ ...target }, { get(_object, key) {
        const method = Reflect.get(target, key, target) as unknown;
        if (typeof method !== 'function' || typeof key !== 'string') return method;
        if (!cache.has(key)) cache.set(key, (...args: unknown[]) => {
          const scope = Object.assign({}, ...args.filter(value => value && typeof value === 'object').map(value => {
            const v = value as Record<string, unknown>;
            // Argument metadata is diagnostic input, never permission to execute getters.
            const nested = (key: string) => {
              try { return Object.getOwnPropertyDescriptor(v, key)?.value as unknown; } catch { return undefined; }
            };
            return { ...debugScopeFrom(v), ...debugScopeFrom(nested('scope')), ...debugScopeFrom(nested('identity')), ...debugScopeFrom(nested('payload')) };
          })) as DebugScope;
          return service.run({ stage, ...scope }, () => {
            if (/^(?:read|list|get|state|blocked|is|active|pending|capabilit)/.test(key)) {
              try {
                const value = Reflect.apply(method, target, args);
                if (value && typeof value.then === 'function') void value.then((result: unknown) => debugEvent(`${stage}.${key}`, { result }),
                  (error: unknown) => debugEvent(`${stage}.${key}`, undefined, 'error', error));
                else debugEvent(`${stage}.${key}`, { result: value });
                return value;
              } catch (error) { debugEvent(`${stage}.${key}`, undefined, 'error', error); throw error; }
            }
            return debugSpan(`${stage}.${key}`, () => Reflect.apply(method, target, args), Object.assign({}, ...args.map(value => debugFacts(value))));
          });
        });
        return cache.get(key);
      } });
    },
    async configure(value) {
      const next = validateConfig(value);
      await directory(hostRoot); regular(configPath);
      const temporary = join(hostRoot, `debug-${randomUUID()}.tmp`);
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(JSON.stringify(next) + '\n'); await file.sync(); } finally { await file.close(); }
      try { regular(configPath); await rename(temporary, configPath); } finally { if (existsSync(temporary)) await unlink(temporary); }
      config = next; active.clear(); waits.clear();
      if (!config.enabled) await service.flush();
      service.run({ ...(config.projectId ? { projectId: config.projectId } : {}) }, () => debugEvent('host.debug.configured', { enabled: config.enabled }));
      return service.status();
    },
    status() {
      const state = output.status();
      return { ...config, queued: state.queued, dropped: dropped + state.dropped, writeFailures: writeFailures + state.writeFailures,
        lastError: lastError ?? state.lastError, ...limits,
        active: [...active.values()].slice(0, 64).map(({ started, ...scope }) => ({ ...scope, elapsedMs: Date.now() - started })) };
    },
    async read(request): Promise<DebugPage> {
      if (Object.keys(request).some(key => !['batchId', 'runId', 'taskId', 'after', 'limit', 'observationAfter'].includes(key))
        || request.batchId !== undefined && !validId(request.batchId) || request.runId !== undefined && !validId(request.runId)
        || request.taskId !== undefined && !validId(request.taskId)
        || request.after !== undefined && (!Number.isSafeInteger(request.after) || request.after < 0)
        || request.observationAfter !== undefined && (!request.runId || !/^runobs_v1_[0-9a-f]{64}$/.test(request.observationAfter))
        || request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 200)) throw new Error('debug_read_invalid');
      await service.flush();
      if (!existsSync(logRoot)) return { records: [], cursor: request.after ?? 0, truncated: false, oldestSequence: null };
      if (lstatSync(logsRoot).isSymbolicLink() || lstatSync(logRoot).isSymbolicLink()) throw new Error('debug_directory_invalid');
      const taskBatches = request.taskId ? options.taskBatches?.(request.taskId) ?? [] : undefined;
      if (taskBatches && (taskBatches.length > 1024 || taskBatches.some(id => !validId(id)))) throw new Error('debug_identity_limit');
      const selected = request.batchId ?? (request.runId ? options.enrich?.({ runId: request.runId }).batchId : request.taskId ? undefined : 'host');
      if (request.runId && !selected) return { records: [], cursor: request.after ?? 0, truncated: false, oldestSequence: null };
      const allowed = taskBatches ? new Set(taskBatches) : undefined;
      if (allowed && selected && !allowed.has(selected)) return { records: [], cursor: request.after ?? 0, truncated: false, oldestSequence: null };
      const bases = selected ? [selected] : [...(allowed ?? [])];
      // Retain files created under the previous default even if the current rotation limit was reduced.
      const names = bases.flatMap(base => Array.from({ length: Math.max(limits.maxFiles, defaultLimits.maxFiles) }, (_, index) =>
        `${base}.jsonl${index ? `.${index}` : ''}`)).filter(name => existsSync(join(logRoot, name)));
      const records: DebugRecord[] = []; let oldest: number | null = null;
      // Read retained files line by line; no Session/body scans and bounded page memory.
      const { createInterface } = await import('node:readline');
      for (const name of names) {
        const path = join(logRoot, name); regular(path);
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await file.stat();
          if (info.size > limits.maxFileBytes + 16384) throw new Error('debug_file_oversized');
          const stream = file.createReadStream({ autoClose: false });
          const reader = createInterface({ input: stream, crlfDelay: Infinity });
          try {
          for await (const line of reader) {
            if (line.length > 16384) continue;
            let value: DebugRecord; try { value = JSON.parse(line); } catch { continue; }
            if (value?.schemaVersion !== 1 || !Number.isSafeInteger(value.sequence)) continue;
            oldest = oldest === null ? value.sequence : Math.min(oldest, value.sequence);
            if (request.runId && value.runId !== request.runId || request.taskId && value.taskId !== request.taskId) continue;
            if (value.sequence <= (request.after ?? 0)) continue;
            records.push(value); records.sort((a, b) => a.sequence - b.sequence);
            if (records.length > (request.limit ?? 100) + 1) records.pop();
          }
          } finally { reader.close(); stream.destroy(); }
        } finally { await file.close(); }
      }
      const truncated = records.length > (request.limit ?? 100);
      if (truncated) records.pop();
      let bytes = 0;
      for (let i = 0; i < records.length; i++) {
        bytes += Buffer.byteLength(JSON.stringify(records[i]));
        if (bytes > 220 * 1024) { records.splice(i); break; }
      }
      return { records, cursor: records.at(-1)?.sequence ?? request.after ?? 0,
        truncated: truncated || bytes > 220 * 1024, oldestSequence: oldest };
    },
    async flush() { await output.flush(); },
    async close() { closed = true; active.clear(); await output.close(); },
  };
  const readDebug = service.read.bind(service);
  service.read = async request => {
    const page = await readDebug(request);
    if (!request.runId || !options.runObservations) return page;
    return { ...page, observation: await options.runObservations(request.runId, request.observationAfter) };
  };
  return service;
}
