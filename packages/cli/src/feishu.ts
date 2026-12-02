import { readFile } from 'node:fs/promises';
import { connectToHost, resolveConnectDataRoot } from 'shiploop-host';
import type { Readable } from 'node:stream';

const HELP = `shiploop feishu list [--data-root <path>] [--json]
shiploop feishu set --input <private-json-file|-> [--data-root <path>] [--json]
shiploop feishu remove --id <botId> --revision <revision> [--data-root <path>] [--json]
set JSON: {"id":"ops","expectedRevision":0,"name":"Operations","key":"...","secret":"..."}
Use key OR webhookUrl. Omitted secret is retained; null removes it. Credentials are never returned.
Select project recipients with policies.feishu.botIds; omitted uses ["default"].
`;
export function parseFeishuArgs(args: readonly string[]) {
  if (args[0] !== 'feishu' || !['list', 'set', 'remove'].includes(args[1] ?? '')) throw new Error('feishu_input_invalid');
  const action = args[1] as 'list' | 'set' | 'remove', flags = new Map<string, string | boolean>();
  for (let i = 2; i < args.length; i++) {
    const key = args[i]!;
    if (!['--input', '--id', '--revision', '--data-root', '--json'].includes(key) || flags.has(key)) throw new Error('feishu_input_invalid');
    if (key === '--json') flags.set(key, true);
    else { const value = args[++i]; if (!value || value.startsWith('--')) throw new Error('feishu_input_invalid'); flags.set(key, value); }
  }
  if (action === 'set' ? !flags.has('--input') || flags.has('--id') || flags.has('--revision')
    : action === 'remove' ? flags.has('--input') || !flags.has('--id') || !flags.has('--revision')
    : flags.has('--input') || flags.has('--id') || flags.has('--revision')) throw new Error('feishu_input_invalid');
  const id = flags.get('--id') as string | undefined, revision = flags.get('--revision');
  if (id !== undefined && !/^[a-z][a-z0-9_-]{0,63}$/.test(id)
    || revision !== undefined && (!/^[1-9]\d*$/.test(String(revision)) || !Number.isSafeInteger(Number(revision)))) throw new Error('feishu_input_invalid');
  return { action, id, revision: Number(revision), input: flags.get('--input') as string | undefined,
    dataRoot: flags.get('--data-root') as string | undefined, json: flags.has('--json') };
}
export async function runFeishuCli(options: { args: readonly string[]; input?: Readable; userHomeDir?: string;
  io: { stdout(value: string): void; stderr(value: string): void } }): Promise<{ exitCode: number }> {
  if (options.args.length === 1 || options.args.includes('--help')) { options.io.stdout(HELP); return { exitCode: 0 }; }
  let client: Awaited<ReturnType<typeof connectToHost>> | undefined;
  const command = `feishu.${options.args[1] ?? 'unknown'}`;
  try {
    const parsed = parseFeishuArgs(options.args);
    let payload: unknown;
    if (parsed.action === 'set') {
      let body = '';
      if (parsed.input === '-') {
        if (!options.input) throw new Error('feishu_input_invalid');
        options.input.setEncoding('utf8');
        for await (const chunk of options.input) {
          body += String(chunk); if (Buffer.byteLength(body) > 16384) throw new Error('feishu_input_invalid');
        }
      } else body = await readFile(parsed.input!, 'utf8');
      if (Buffer.byteLength(body) > 16384) throw new Error('feishu_input_invalid');
      try { payload = JSON.parse(body); } catch { throw new Error('feishu_input_invalid'); }
    }
    const root = resolveConnectDataRoot(parsed.dataRoot ? { dataRoot: parsed.dataRoot }
      : options.userHomeDir ? { userHomeDir: options.userHomeDir } : {});
    client = await connectToHost({ canonicalRoot: root.canonicalRoot });
    const result = parsed.action === 'list' ? await client.listFeishuBots() : parsed.action === 'set'
      ? await client.setFeishuBot(payload as Parameters<typeof client.setFeishuBot>[0])
      : await client.removeFeishuBot({ id: parsed.id!, expectedRevision: parsed.revision });
    options.io.stdout(JSON.stringify({ ok: true, command, result }) + '\n');
    return { exitCode: 0 };
  } catch (error) {
    const value = error as { code?: string; details?: { reason?: string }; message?: string };
    const invalid = value.message === 'feishu_input_invalid';
    const code = invalid ? 'invalid_input' : typeof value.code === 'string' && /^[a-z_]{1,64}$/.test(value.code) ? value.code : 'feishu_unavailable';
    const reason = value.details?.reason;
    options.io.stdout(JSON.stringify({ ok: false, command, error: { code,
      ...(typeof reason === 'string' && /^feishu_[a-z_]+$/.test(reason) ? { reason } : {}) } }) + '\n');
    return { exitCode: invalid ? 2 : 1 };
  } finally { client?.close(); }
}
