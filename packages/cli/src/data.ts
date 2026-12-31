import { runDataMigration } from 'shiploop-host';

const usage = `shiploop data root [--data-root PATH] [--json]
shiploop data migrate-preview --to PATH [--backup-dir DIR] [--data-root PATH] [--json]
shiploop data migrate --to PATH [--backup-dir DIR] --preview-digest HASH [--data-root PATH] [--json]
shiploop data migrate-status [--json]
shiploop data migrate-cancel|migrate-resume|migrate-cleanup --migration-id ID [--json]
`;

export async function runDataCli(
  args: string[],
  io: { stdout: (s: string) => void; stderr: (s: string) => void },
  cli: string,
) {
  const action = args[1] ?? '';
  const command = 'data.' + action;
  if (args.includes('--help')) {
    io.stdout(usage);
    return { exitCode: 0 };
  }
  const flags = new Map<string, string>();
  const plan = action === 'migrate-preview' || action === 'migrate';
  const control = ['migrate-cancel', 'migrate-resume', 'migrate-cleanup', '_worker'].includes(action);
  const allowed = [
    '--data-root',
    ...(plan ? ['--to', '--backup-dir'] : []),
    ...(action === 'migrate' ? ['--preview-digest'] : []),
    ...(control ? ['--migration-id'] : []),
  ];
  try {
    if (!plan && !control && !['root', 'migrate-status'].includes(action)) throw Error('invalid_arguments');
    for (let i = 2; i < args.length; i++) {
      const key = args[i]!;
      if (key === '--json') continue;
      const value = args[++i];
      if (!allowed.includes(key) || flags.has(key) || !value || value.startsWith('--'))
        throw Error('invalid_arguments');
      flags.set(key, value);
    }
    if (
      (control && !flags.has('--migration-id')) ||
      (plan && !flags.has('--to')) ||
      (action === 'migrate' && !flags.has('--preview-digest'))
    )
      throw Error('invalid_arguments');
    const result = await runDataMigration({
      action,
      cli,
      source: flags.get('--data-root'),
      to: flags.get('--to'),
      backupDir: flags.get('--backup-dir'),
      previewDigest: flags.get('--preview-digest'),
      id: flags.get('--migration-id'),
    });
    io.stdout(JSON.stringify({ ok: true, command, result }) + '\n');
    return { exitCode: 0 };
  } catch (e) {
    const error = e as { message?: string; code?: string; details?: { reason?: string } };
    const diagnostic = error.message?.match(/^(migration_[a-z_]+): (.+)$/);
    const code =
      diagnostic?.[1] ??
      error.details?.reason ??
      (error.message && /^[a-zA-Z0-9_.:-]{1,128}$/.test(error.message)
        ? error.message
        : (error.code ?? 'migration_failed'));
    const message = diagnostic?.[2] ?? (code === 'invalid_arguments' ? usage : '数据目录操作失败 ' + code);
    if (args.includes('--json'))
      io.stdout(JSON.stringify({ ok: false, command, error: { code, message } }) + '\n');
    else io.stderr(message + '\n');
    return { exitCode: code === 'invalid_arguments' ? 2 : 1 };
  }
}
