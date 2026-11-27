import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CommandProcessPort } from '../../../packages/core/src/ports/command-process.ts';
import { createProbeProcessAdapter } from '../../../packages/core/src/adapters/process/probe-process.ts';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createGitCommitDriver } from '../../../packages/core/src/adapters/fs/git-commit-driver.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { initGitRepo, commitAll, git } from '../../helpers/git-repo.ts';

const boxes: ReturnType<typeof createTempSandbox>[] = [];
afterEach(() => { for (const box of boxes.splice(0)) box.cleanup(); });
function fixture(confirmed: boolean, resultConfirmed = confirmed, allowRemoteRead=false) {
  const box = createTempSandbox(); boxes.push(box);
  const directory = join(box.path, 'probe-processes');
  let ordinal = 0;
  const processes: CommandProcessPort = { async start(_request, confirm) {
    const identity = { launchId: `probe-${++ordinal}`, pid: ordinal, processGroupId: ordinal, startTime: 'test' };
    await confirm(identity);
    expect(JSON.parse(readFileSync(join(directory, `${identity.launchId}.json`), 'utf8'))).toEqual(identity);
    const stop = { confirmed };
    return { identity, output: (async function* () {})(), stopped: Promise.resolve(stop),
      result: Promise.resolve({ exitCode: 0, signal: null, reason: null, outputBytes: 0, droppedOutputBytes: 0, stop: { confirmed: resultConfirmed } }),
      query: () => ({ identity, state: 'stopped', bufferedOutputBytes: 0 }), cancel: async () => ({ accepted: true }) };
  } };
  return { box, directory, port: createProbeProcessAdapter({ dataRoot: box.path, processes, allowRemoteRead }) };
}
const request = { argv: ['/usr/bin/git', 'rev-parse', 'HEAD'], cwd: '/tmp', environment: {},
  timeoutMs: 1000, maxInputBytes: 65536, maxOutputBytes: 1024 };

it('durably records active probe identities and removes only confirmed stopped evidence without accumulating artifacts', async () => {
  const f = fixture(true);
  for (let i = 0; i < 50; i++) {
    const handle = await f.port.start(request, async identity => ({ launchId: identity.launchId }));
    expect((await handle.stopped).confirmed).toBe(true);
  }
  expect(readdirSync(f.directory)).toEqual([]);
  expect(existsSync(join(f.box.path, 'projects'))).toBe(false);
});

it('retains uncertain process evidence', async () => {
  const f = fixture(false);
  const handle = await f.port.start(request, async identity => ({ launchId: identity.launchId }));
  expect((await handle.stopped).confirmed).toBe(false);
  expect(readdirSync(f.directory)).toEqual(['probe-1.json']);
});

it('retains evidence when result and stopped disagree', async () => {
  const f = fixture(true, false);
  const handle = await f.port.start(request, async identity => ({ launchId: identity.launchId }));
  await handle.result;
  expect(readdirSync(f.directory)).toEqual(['probe-1.json']);
});

it('preserves identity when admission rejects and startup cannot return stop proof', async () => {
  const f = fixture(true);
  await expect(f.port.start(request, async () => { throw new Error('admission rejected'); })).rejects.toThrow('admission rejected');
  expect(readdirSync(f.directory)).toEqual(['probe-1.json']);
});

it('rejects mutating commands before spawning', async () => {
  const f = fixture(true);
  for (const argv of [['/usr/bin/git', 'commit'], ['/usr/bin/git', 'worktree', 'remove', '/tmp/x'],
    ['/usr/bin/git', 'symbolic-ref', 'HEAD', 'refs/heads/new'], ['/bin/sh', '-c', 'true']]) {
    await expect(f.port.start({ ...request, argv }, async identity => ({ launchId: identity.launchId }))).rejects.toThrow();
  }
  expect(existsSync(f.directory)).toBe(false);
});

it('observes configured remote identity and pushed SHA through the real read-only driver without permanent artifacts',async()=>{
  const box=createTempSandbox();boxes.push(box);const source=join(box.path,'source'),remote=join(box.path,'remote.git');
  initGitRepo(source);writeFileSync(join(source,'file.txt'),'committed');const head=commitAll(source,'initial');
  git(['init','--bare',remote],box.path);git(['remote','add','origin',remote],source);
  git(['push','origin','HEAD:refs/heads/feature/test'],source);
  const port=createProbeProcessAdapter({dataRoot:box.path,processes:createCommandProcessAdapter(),allowRemoteRead:true});
  const driver=createGitCommitDriver({processes:port,confirmProcessIdentity:async identity=>({launchId:identity.launchId})})
    .open({canonicalPath:realpathSync(source),gitCommonDir:realpathSync(join(source,'.git'))} as any,()=>{});
  expect(await driver.remoteIdentity!('origin')).toMatch(/^[a-f0-9]{64}$/);
  expect(await driver.remoteHead!('origin','feature/test')).toBe(head);
  expect(readdirSync(join(box.path,'probe-processes'))).toEqual([]);
});

it('remote observation opt-in still rejects push and remote mutation',async()=>{
  const f=fixture(true,true,true);
  for(const argv of [['/usr/bin/git','push','origin','HEAD'],['/usr/bin/git','remote','set-url','origin','other'],
    ['/usr/bin/git','-c','protocol.file.allow=always','commit'],['/usr/bin/git','ls-remote','--upload-pack=sh','origin']]){
    await expect(f.port.start({...request,argv},async i=>({launchId:i.launchId}))).rejects.toThrow();
  }
  expect(existsSync(f.directory)).toBe(false);
});
