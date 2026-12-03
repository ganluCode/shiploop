import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createHarnessCommandController, createCommandControlledHarness } from '../../../../packages/core/src/application/harness-commands.ts';
import type { HarnessCommandOptions, HarnessCommand } from '../../../../packages/core/src/application/harness-commands.ts';
import type { CommandProcessHandle, CommandProcessResult } from '../../../../packages/core/src/ports/command-process.ts';
import type { WorkRecordingPublisher } from '../../../../packages/core/src/application/work-recording-publish.ts';
import { createWorkRecordingPublisher } from '../../../../packages/core/src/application/work-recording-publish.ts';
import type { ArtifactPublisher } from '../../../../packages/core/src/application/artifact-publish.ts';
import type { RuntimeEventPayload, RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
const SECRET = 'known-secret-value';
const command: HarnessCommand = { commandId: 'call', invocationId: 'invocation', tool: 'execute_command',
  cwd: '/work/attempt', executable: '/usr/bin/printf', argv: [SECRET] };
function fixture(chunks: { stream: 'stdout' | 'stderr'; bytes: Uint8Array }[] = [], result: Partial<CommandProcessResult> = {}) {
  const events: RuntimeEventPayload[] = []; const bodies: { stream: string; text: string }[] = []; let clock = 10, starts = 0, stops = 0;
  const ref = (purpose: string) => ({ projectId: 'project', artifactId: purpose, kind: 'execution-input', purpose, version: 1,
    contentHash: createHash('sha256').update('body').digest('hex'), sizeBytes: 4, locator: purpose, mediaType: 'text/plain', origin: { kind: 'artifact' } });
  const request = { schemaVersion: 1, projectId: 'project', featureId: 'feature', sessionId: 'session', executionVersion: 1,
    owner: { principalId: 'owner', hostInstanceId: 'host' }, identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt' },
    invocationId: 'invocation', strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'),
    cwd: { root: 'managed-work', relativePath: 'attempt' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 1000, maxEvents: 100, maxOutputBytes: 10000 }, recovery: { mode: 'new' },
    workAccess: { schemaVersion: 1, projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt', invocationId: 'invocation', executionVersion: 1,
      owner: { principalId: 'owner', hostInstanceId: 'host' }, strategy: { runtime: 'fake', provider: 'provider', model: 'model' },
      permissions: { grants: [], isolation: 'trusted_project' }, grantId: '11111111-1111-4111-8111-111111111111', policyDigest: 'a'.repeat(64),
      authentication: { status: 'ready', digest: 'a'.repeat(64), sourceRef: '11111111-1111-4111-8111-111111111111', kind: 'local_login' }, resources: { digest: 'a'.repeat(64), entries: [] } } } as RuntimeExecutionRequest;
  const measured = chunks.reduce((n, c) => n + c.bytes.length, 0);
  const handle: { -readonly [K in keyof CommandProcessHandle]: CommandProcessHandle[K] } = { identity: { launchId: 'launch', pid: 42, processGroupId: 42, startTime: 'os' },
    output: { async *[Symbol.asyncIterator]() { for (const c of chunks) { clock += 5; yield c; } } },
    result: Promise.resolve({ exitCode: 0, signal: null, reason: null, outputBytes: measured, droppedOutputBytes: 0,
      stop: { confirmed: true }, ...result }), stopped: Promise.resolve({ confirmed: true }),
    cancel: vi.fn(async () => ({ accepted: true })), query: () => ({ identity: handle.identity, state: 'stopped', bufferedOutputBytes: 0 }) };
  const publishBody: WorkRecordingPublisher['publishBody'] = async input => {
    const chunks: Buffer[] = []; for await (const bytes of input.content) chunks.push(Buffer.from(bytes));
    const data = Buffer.concat(chunks);
    bodies.push({ stream: input.kind, text: data.toString('utf8') });
    return { status: 'complete', ref: { artifactId: input.kind, contentHash: input.expectedHash, sizeBytes: data.length, locator: input.locator }, observedBytes: data.length, retainedBytes: data.length, truncated: false, redacted: false, gapReasons: [] };
  };
  const audit = { protectedValues: [SECRET], maxOutputBytes: 1024, timeoutMs: 1000, nowMs: () => clock,
    publish: (e: RuntimeEventPayload) => { events.push(e); }, requestStop: () => { stops++; }, publishBody };
  const options: HarnessCommandOptions = { request, cwd: command.cwd,
    policy: { policyDigest: 'a'.repeat(64), rules: [{ executable: command.executable, executableIdentity: 'file', argv: [SECRET], approval: false }], protectedRoots: ['/core'] },
    beforeTool: async () => ({ cwd: command.cwd, environment: {}, toolEnvironment: {}, prompt: '', inputManifest: '' }),
    inspectExecutable: async path => ({ path, identity: 'file' }), inspectPaths: async () => [], timeoutMs: 1000, audit };
  const start = async () => { starts++; return handle; };
  return { options, audit, events, bodies, handle, start, starts: () => starts, stops: () => stops, controller: () => createHarnessCommandController(options) };
}
const chunk = (s: string, stream: 'stdout' | 'stderr' = 'stdout') => ({ stream, bytes: Buffer.from(s) });
const output = (bodies: {stream: string; text: string}[]) => bodies;
it('keeps command output body out of ordinary runtime events', async () => {
  const body = 'distinct command body';
  const f = fixture([chunk(body)]);
  await f.controller().executeProcess(command, f.start);
  expect(JSON.stringify(f.events)).not.toContain(body);
});

it('audits real controller permission and nonzero exit with identity and safe summary', async () => {
  const f = fixture([chunk('safe output')], { exitCode: 7 });
  const result = await f.controller().executeProcess(command, f.start);
  expect(result).toMatchObject({ projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session',
    invocationId: 'invocation', policyDigest: 'a'.repeat(64), permission: 'allowed', exitCode: 7, signal: null,
    retainedBytes: 11, droppedBytes: 0, durationMs: 5, stopConfirmed: true, truncated: false });
  expect(result.commandDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toContain('safe output'); expect(JSON.stringify([result,f.events])).not.toContain(SECRET);
  expect(f.events.map(e => e.kind)).toEqual(['tool_started','tool_finished']);
  expect(output(f.bodies).map(x=>x.text).join('')).toBe('safe output');
  expect(JSON.stringify(f.events)).not.toContain('safe output');
  expect(result.outputRefs.stdout).toMatchObject({ artifactId: 'stdout', contentHash: createHash('sha256').update('safe output').digest('hex') });
});
it('does not count artifact publication latency as process duration', async () => {
  const f = fixture([chunk('data')]); let time = 10; f.audit.nowMs = () => time;
  const publishBody = f.audit.publishBody;
  f.audit.publishBody = async input => { time += 500; return publishBody(input); };
  const evidence = await f.controller().executeProcess(command, f.start);
  expect(evidence.durationMs).toBe(0);
});

it('publishes redacted output through the real Work Recording publisher', async () => {
  const stored: string[] = [];
  const artifacts: ArtifactPublisher = { async publishArtifact(raw) {
    const input = raw as import('../../../../packages/core/src/application/artifact-publish.ts').PublishArtifactInput;
    const chunks: Uint8Array[] = []; for await (const part of input.content) chunks.push(part);
    const data = Buffer.concat(chunks); stored.push(data.toString('utf8'));
    return { artifact: { id: 'artifact-1', projectId: input.projectId, kind: input.kind, mediaType: input.mediaType,
      status: 'ready', expectedHash: input.expectedHash, contentHash: createHash('sha256').update(data).digest('hex'),
      sizeBytes: data.length, locator: input.locator, version: 1, failureReason: null, revision: 2, createdAtUtcMs: 1, updatedAtUtcMs: 1 }, finalRelativePath: 'artifacts/1' };
  } };
  const publisher = createWorkRecordingPublisher({ artifacts, limits: { maxBodyBytes: 2048, maxAttachmentBytes: 2048,
    maxTotalBytes: 4096, maxChunkBytes: 1024, maxQueueBytes: 1024 } });
  const f = fixture([chunk('hello '+SECRET.slice(0, 5)), chunk(SECRET.slice(5))]);
  f.audit.publishBody = publisher.publishBody;
  const evidence = await f.controller().executeProcess(command, f.start);
  expect(stored).toEqual(['hello [REDACTED]']);
  expect(evidence.outputRefs.stdout?.contentHash).toBe(createHash('sha256').update(stored[0]).digest('hex'));
  expect(JSON.stringify(f.events)).not.toContain('hello');
});

it('redacts known secrets across arbitrary byte chunks and keeps stdout/stderr separate', async () => {
  const bytes = Buffer.from('前'+SECRET+'后');
  const f = fixture([...Array.from(bytes, b=>({stream:'stdout' as const, bytes:Uint8Array.of(b)})), chunk(SECRET.slice(0,4),'stderr')]);
  const r=await f.controller().executeProcess(command,f.start);
  const out=output(f.bodies).filter(x=>x.stream==='stdout').map(x=>x.text).join('');
  const err=output(f.bodies).filter(x=>x.stream==='stderr').map(x=>x.text).join('');
  expect(out).toBe('前[REDACTED]后');expect(err).toBe('[REDACTED]');expect(r.redacted).toBe(true);
  expect(JSON.stringify(f.events)).not.toContain(SECRET);
});
it('redacts complete and partial authentication headers at end of stream', async()=>{
  const f=fixture([chunk('Authorization: abc'),chunk('def\nvisible')]);await f.controller().executeProcess(command,f.start);
  expect(output(f.bodies).map(x=>x.text).join('')).toBe('authorization: [REDACTED]\nvisible');
});
it('does not flush a secret prefix when truncation interrupts matching',async()=>{
  const f=fixture([chunk('public '+SECRET)]);f.audit.maxOutputBytes=10;
  const r=await f.controller().executeProcess(command,f.start);
  expect(r).toMatchObject({truncated:true,redacted:true,observedBytes:25});
  expect(output(f.bodies).map(x=>x.text).join('')).toBe('public [REDACTED]');
  expect(JSON.stringify(f.events)).not.toContain('kno');
});
it('bounds emitted chunks and counts stream bytes once, including dropped process output',async()=>{
  const f=fixture([chunk('x'.repeat(100000))],{droppedOutputBytes:5});
  const r=await f.controller().executeProcess(command,f.start);
  expect(r).toMatchObject({observedBytes:100005,retainedBytes:1024,droppedBytes:98981,truncated:true});
  expect(output(f.bodies).every(x=>Buffer.byteLength(x.text)<=4096)).toBe(true);
});
it('records denied permissions without launching or exposing command arguments',async()=>{
  const f=fixture();Object.assign(f.options.policy, {rules: []});const c=f.controller();
  await expect(c.executeProcess(command,f.start)).rejects.toMatchObject({kind:'permission'});
  expect(f.starts()).toBe(0);expect(JSON.stringify(f.events)).not.toContain(SECRET);
  const finished=f.events.find(e=>e.kind==='tool_finished');expect(JSON.parse(finished!.output!)).toMatchObject({permission:'denied',exitCode:null,stopConfirmed:null});
});
it.each(['false','throw'] as const)('stops before side effects on required publication failure: %s',async mode=>{
  const f=fixture();f.audit.publish=()=>{if(mode==='throw')throw new Error(SECRET);return false;};const c=f.controller();
  await expect(c.executeProcess(command,f.start)).rejects.toMatchObject({reason:'command_audit_unavailable'});
  expect(f.starts()).toBe(0);expect(f.stops()).toBe(1);
  await expect(c.executeProcess({...command,commandId:'next'},f.start)).rejects.toMatchObject({reason:'command_audit_unavailable'});
});
it('records safe gap and stops when output stream throws a nested secret error',async()=>{
  const f=fixture();f.handle.output={async *[Symbol.asyncIterator](){yield chunk(SECRET.slice(0,5));throw new Error(SECRET,{cause:{secret:SECRET}});}};
  await expect(f.controller().executeProcess(command,f.start)).rejects.toMatchObject({reason:'command_audit_output_failed'});
  expect(f.stops()).toBe(1);expect(f.handle.cancel).toHaveBeenCalledTimes(1);expect(JSON.stringify(f.events)).not.toContain(SECRET);
  expect(JSON.stringify(f.events)).toContain('command_audit_output_failed');
});
it('preserves null process result fields and unknown stop; does not claim success',async()=>{
  const f=fixture([],{exitCode:null,signal:null,reason:'supervisor_lost',stop:{confirmed:false}});
  const r=await f.controller().executeProcess(command,f.start);expect(r).toMatchObject({exitCode:null,signal:null,stopConfirmed:false,reason:'supervisor_lost'});
});
it('does not allow opaque execution to evade required process evidence',async()=>{
  const f=fixture();await expect(f.controller().execute(command,async()=>SECRET)).rejects.toMatchObject({reason:'command_audit_process_required'});expect(f.starts()).toBe(0);
});
it('consumes a command decision once and never repeats a side effect',async()=>{
  const f=fixture();const c=f.controller();await c.executeProcess(command,f.start);
  await expect(c.executeProcess(command,f.start)).rejects.toMatchObject({reason:'command_decision_consumed'});expect(f.starts()).toBe(1);
});
it('rejects invalid redaction configuration before any process can start',()=>{
  const f=fixture();f.audit.protectedValues=['s'.repeat(5000)];expect(()=>f.controller()).toThrow('command_audit_configuration_invalid');
});

it('stops and records no raw fallback when the Recorder channel closes during output',async()=>{
  const f=fixture([chunk(SECRET)]);f.audit.publishBody=async()=>{ throw new Error(SECRET); };
  await expect(f.controller().executeProcess(command,f.start)).rejects.toMatchObject({reason:'command_audit_unavailable'});
  expect(f.starts()).toBe(1);expect(f.stops()).toBe(1);expect(f.handle.cancel).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.events)).not.toContain(SECRET);
});
it('bounds a stalled output stream while observing an already settled result',async()=>{
  vi.useFakeTimers();try{const f=fixture();f.handle.output={ [Symbol.asyncIterator](){return {next:()=>new Promise(()=>{})};} };
  const pending=expect(f.controller().executeProcess(command,f.start)).rejects.toMatchObject({reason:'command_audit_output_failed'});
  await vi.advanceTimersByTimeAsync(1100);await pending;expect(f.stops()).toBe(1);expect(f.handle.cancel).toHaveBeenCalledTimes(1);
  }finally{vi.useRealTimers();}
});
it('wires audit from public workspace registration through permission checks and actual process consumption',async()=>{
  const f=fixture([chunk(SECRET)],{exitCode:2});const request=f.options.request;
  const token={binding:{id:'binding',projectId:'project',canonicalPath:'/repo',gitCommonDir:'/repo/.git',repoIdentity:'repo',revision:1,bindingRevision:1,createdAtUtcMs:1,updatedAtUtcMs:1},authorizedRoot:'/work',canonicalPath:command.cwd,resourceKey:'workspace:key'};
  let commands!:ReturnType<typeof createHarnessCommandController>;
  const bound=createCommandControlledHarness({capabilities:{initialInput:'supported',cancel:'supported',stop:'supported',usage:'unsupported',permissions:{},isolation:{trusted_project:'supported'},recovery:{conversation:'unsupported',checkpoint:'unsupported'}},
    environmentNames:[],resolve:async()=>({request,cwd:command.cwd,prompt:'body',inputManifest:'body',environment:{}}),
    workspace:{request,identity:{projectId:'project',attemptId:'attempt',owner:'owner',hostInstanceId:'host',executionVersion:1},workspace:token,
      authority:{inspect:()=>token,verify:async()=>token},workspaceRoots:{'managed-work':'/work'},expectedBranch:'approved',currentRequest:async()=>request,
      inspect:async()=>({canonicalPath:command.cwd,gitCommonDir:'/repo/.git',repoIdentity:'repo',branch:'approved',directoryIdentity:{device:'1',inode:'2',birthtimeNs:'3'}})},
    commands:{...f.options},start:async(_p,_c,controller)=>{commands=controller;return {send:async()=>({accepted:true,reason:null}),cancel:async()=>({accepted:true,reason:null}),stop:async()=>({schemaVersion:1,confirmed:true,checkedAtUtc:'2026-11-29T00:00:00.000Z',detail:null}),stopped:new Promise(()=>{}),result:new Promise(()=>{}),usage:async()=>null,events:{async *[Symbol.asyncIterator](){}}};}});
  const prepared=await bound.adapter.prepare(request);await bound.adapter.start(prepared);
  expect(await commands.executeProcess(command,f.start)).toMatchObject({permission:'allowed',exitCode:2,redacted:true});
  expect(f.starts()).toBe(1);expect(JSON.stringify(f.events)).not.toContain(SECRET);
});
