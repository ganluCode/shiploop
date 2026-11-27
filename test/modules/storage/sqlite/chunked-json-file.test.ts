import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';
import { readChunkedJsonFile, writeChunkedJsonFile } from '../../../../packages/core/src/adapters/fs/chunked-json-file.ts';

it('roundtrips a large manifest without stringifying its root or complete entry arrays', async () => {
  const box = createTempSandbox('chunked-json-');
  try {
    const path = join(box.path, 'manifest.json');
    const manifest = { schemaVersion: 1, files: Array.from({ length: 10000 }, (_, i) => ({
      logicalPath: `artifacts/${i}`, text: '中文\n\\"', size: i,
    })), sources: [{ kind: 'artifact', valid: true }], optional: null };
    const stringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation((value, ...args) => {
      if (value === manifest || value === manifest.files) throw new RangeError('Invalid string length');
      return stringify(value, ...args);
    });
    try { await writeChunkedJsonFile(path, manifest); } finally { spy.mockRestore(); }
    const bytes = readFileSync(path);
    expect(JSON.parse(bytes.toString('utf8'))).toEqual(manifest);
    const result = readChunkedJsonFile(path);
    expect(result.value).toEqual(manifest);
    expect(result.digest).toBe(createHash('sha256').update(bytes).digest('hex'));
    await expect(writeChunkedJsonFile(path, manifest)).rejects.toThrow();
  } finally { box.cleanup(); }
});

it.each(['{"files":[', '{"x":true} garbage', '{"x":true}{"y":false}'])('rejects incomplete or trailing JSON: %s', text => {
  const box = createTempSandbox('chunked-json-invalid-');
  try { const path = join(box.path, 'manifest.json'); writeFileSync(path, text); expect(() => readChunkedJsonFile(path)).toThrow(); }
  finally { box.cleanup(); }
});
