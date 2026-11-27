import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CommandProcessError } from '../../ports/command-process.js';
import type { CommandProcessPort } from '../../ports/command-process.js';

/** Read-only Git probes need durable active identities, not permanent Artifacts.
 * Unknown stops and interrupted starts retain their files for diagnosis. Writer
 * operations keep their existing operation/lease evidence and cannot use this port.
 */
export function createProbeProcessAdapter(options: { dataRoot: string; processes: CommandProcessPort;
  /** Explicit read-only remote observation; never enables push or remote mutation. */
  allowRemoteRead?: boolean }): CommandProcessPort {
  const directory = join(realpathSync(options.dataRoot), 'probe-processes');
  return { async start(request, confirm, signal) {
    const args = [...request.argv];
    if (args.shift() !== '/usr/bin/git') throw new CommandProcessError('invalid_input');
    let remoteProtocol=false;
    while (args[0] === '-c' || args[0] === '--no-optional-locks') {
      if (args.shift() === '-c') {
        const setting = args.shift();
        if(options.allowRemoteRead===true&&setting&&/^protocol\.(?:https|ssh|file)\.allow=always$/.test(setting)){
          remoteProtocol=true;continue;
        }
        if (!setting || !/^(?:core\.(?:fsmonitor|untrackedCache)=false|core\.hooksPath=\/dev\/null|gc\.auto=0|maintenance\.auto=false|protocol\.allow=never|commit\.gpgsign=false)$/.test(setting)) {
          throw new CommandProcessError('invalid_input');
        }
      }
    }
    const command = args.shift();
    const remoteRead=options.allowRemoteRead===true&&(
      command==='remote'&&args.length===4&&args[0]==='get-url'&&args[1]==='--push'&&args[2]==='--all'
        && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(args[3]!)
      || command==='ls-remote'&&args.length===4&&args[0]==='--heads'&&args[1]==='--'
        && !!args[2]&&!args[2].startsWith('-')&&!args[2].includes('\0')&&/^refs\/heads\/[^\0\s]+$/.test(args[3]!));
    if(remoteProtocol&&!remoteRead)throw new CommandProcessError('invalid_input');
    if (!command || (!['rev-parse', 'show-ref', 'ls-files', 'ls-tree', 'merge-base', 'check-ref-format'].includes(command)
      && !remoteRead
      && !(command === 'cat-file' && ['-t', 'commit'].includes(args[0]!))
      && !(command === 'symbolic-ref' && args.length === 2 && args[0] === '--quiet' && args[1] === 'HEAD')
      && !(command === 'worktree' && args[0] === 'list')
      && !(command === 'status' && args.includes('--porcelain=v1')))) throw new CommandProcessError('invalid_input');
    // Disable optional writes, lazy fetch, hooks and config-driven helpers even
    // when a caller uses the general Git facts driver.
    const argv = ['/usr/bin/git', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', ...request.argv.slice(1)];
    let evidencePath: string | undefined;
    const handle = await options.processes.start({ ...request, argv,
      environment: { ...request.environment, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } }, async identity => {
      if (!/^[A-Za-z0-9-]{1,128}$/.test(identity.launchId)) throw new CommandProcessError('invalid_input');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== directory) throw new CommandProcessError('invalid_input');
      evidencePath = join(directory, `${identity.launchId}.json`);
      const file = await open(evidencePath, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(identity)); await file.sync(); } finally { await file.close(); }
      const parent = await open(directory, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
      return confirm(identity);
    }, signal);
    // Preserve the underlying result/output promises; only completion of evidence
    // cleanup extends stopped. Both independent stop observations must agree.
    const stopped = Promise.all([handle.stopped, handle.result]).then(async ([stop, result]) => {
      if (stop.confirmed && result.stop.confirmed && evidencePath) {
        try { await unlink(evidencePath); } catch { /* Retaining evidence is safe when cleanup fails. */ }
      }
      return stop;
    });
    return { ...handle, stopped };
  } };
}
