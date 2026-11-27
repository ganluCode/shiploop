import { createHash } from 'node:crypto';
import { constants, openSync, readSync, closeSync, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { JSONParser } from '@streamparser/json';

/** Manifest entries are independent JSON values; never join all entries into one V8 string. */
export async function writeChunkedJsonFile(path: string, value: object): Promise<void> {
  function* parts() {
    yield '{';
    let first = true;
    for (const [key, field] of Object.entries(value)) {
      if (field === undefined) continue;
      yield `${first ? '' : ','}${JSON.stringify(key)}:`;
      first = false;
      if (Array.isArray(field)) {
        yield '[';
        for (let i = 0; i < field.length; i++) yield `${i ? ',' : ''}${JSON.stringify(field[i])}`;
        yield ']';
      } else yield JSON.stringify(field);
    }
    yield '}';
  }
  function* buffers() {
    let size = 0;
    const batch: string[] = [];
    for (const part of parts()) {
      batch.push(part); size += part.length;
      if (size >= 65536) { yield Buffer.from(batch.join('')); batch.length = 0; size = 0; }
    }
    if (batch.length) yield Buffer.from(batch.join(''));
  }
  await pipeline(Readable.from(buffers()), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
}

/** Preserve the exact-byte digest and ordinary JSON format without decoding one huge string. */
export function readChunkedJsonFile(path: string): { value: unknown; digest: string } {
  const parser = new JSONParser({ paths: ['$'], keepStack: true });
  let value: unknown, complete = false;
  parser.onValue = element => { if (element.stack.length === 0) { value = element.value; complete = true; } };
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(65536);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    for (;;) {
      const bytes = readSync(fd, buffer);
      if (!bytes) break;
      const chunk = buffer.subarray(0, bytes);
      hash.update(chunk); parser.write(chunk);
    }
    if (!parser.isEnded) parser.end();
    if (!complete) throw new SyntaxError('Incomplete JSON file');
    return { value, digest: hash.digest('hex') };
  } finally { closeSync(fd); }
}
