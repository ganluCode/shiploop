import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** Auxiliary files only. Callers must not use these logs as execution authority. */
export function createProgressLogWriter(dataRoot: string, options: { maxBytes?: number } = {}) {
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('Invalid progress log size');
  const directory = join(dataRoot, 'logs', 'batches');
  function ensureDirectory() {
    for (const path of [join(dataRoot, 'logs'), directory]) {
      if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
      if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) throw new Error('progress_directory_invalid');
    }
  }
  function regular(path: string) {
    if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) throw new Error('progress_file_invalid');
  }
  function write(path: string, value: string, append: boolean) {
    regular(path);
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW
      | (append ? constants.O_APPEND : constants.O_TRUNC), 0o600);
    try {
      if (!fstatSync(fd).isFile()) throw new Error('progress_file_invalid');
      const bytes = Buffer.from(value);
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    } finally { closeSync(fd); }
  }
  function append(id: string, line: string, extension: 'log' | 'jsonl') {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error('progress_batch_invalid');
    ensureDirectory();
    const path = join(directory, `${id}.${extension}`);
    regular(path);
    if (extension === 'jsonl' && (line.length > 1999 || /[\r\n\u0000-\u001f\u007f]/.test(line))) throw new Error('progress_json_invalid');
    const text = line.replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').slice(0, 2000) + '\n';
    if (existsSync(path) && lstatSync(path).size + Buffer.byteLength(text) > maxBytes) {
      for (const file of [path + '.1', path + '.2']) regular(file);
      if (existsSync(path + '.2')) unlinkSync(path + '.2');
      if (existsSync(path + '.1')) renameSync(path + '.1', path + '.2');
      renameSync(path, path + '.1');
    }
    write(path, text, true);
  }
  return {
    appendBatch: (id: string, line: string) => append(id, line, 'log'),
    appendStructured: (id: string, line: string) => append(id, line, 'jsonl'),
    readNotificationCursor(): { rowid: number; resultId: string | null } | null {
      ensureDirectory();
      const path = join(directory, '.notification-cursor.json');
      regular(path);
      if (!existsSync(path)) return null;
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (fstatSync(fd).size > 512) throw Error('progress_cursor_invalid');
        const value = JSON.parse(readFileSync(fd, 'utf8')) as { schemaVersion: number; rowid: number; resultId: string | null };
        if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.rowid) || value.rowid < 0
          || !(value.rowid === 0 && value.resultId === null || value.rowid > 0 && typeof value.resultId === 'string'
            && /^[A-Za-z0-9_.:-]{1,256}$/.test(value.resultId))) throw Error('progress_cursor_invalid');
        return { rowid: value.rowid, resultId: value.resultId };
      } finally { closeSync(fd); }
    },
    saveNotificationCursor(value: { rowid: number; resultId: string | null }) {
      if (!Number.isSafeInteger(value.rowid) || value.rowid < 0
        || !(value.rowid === 0 && value.resultId === null || value.rowid > 0 && typeof value.resultId === 'string'
          && /^[A-Za-z0-9_.:-]{1,256}$/.test(value.resultId))) throw Error('progress_cursor_invalid');
      ensureDirectory();
      const path = join(directory, '.notification-cursor.json');
      write(path + '.tmp', JSON.stringify({ schemaVersion: 1, rowid: value.rowid, resultId: value.resultId }), false);
      regular(path); renameSync(path + '.tmp', path);
    },
    readCursor(): number | null {
      ensureDirectory();
      let path = join(directory, '.cursor');
      regular(path);
      if (!existsSync(path)) {
        // Continue the old scan position without creating or updating Run log files.
        const legacyDirectory = join(dataRoot, 'logs', 'runs');
        if (!existsSync(legacyDirectory)) return null;
        if (!lstatSync(legacyDirectory).isDirectory() || lstatSync(legacyDirectory).isSymbolicLink()) throw new Error('progress_directory_invalid');
        path = join(legacyDirectory, '.cursor');
        regular(path);
        if (!existsSync(path)) return null;
      }
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (fstatSync(fd).size > 32) throw new Error('progress_cursor_invalid');
        const value = readFileSync(fd, 'utf8');
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('progress_cursor_invalid');
        return Number(value);
      } finally { closeSync(fd); }
    },
    saveCursor(sequence: number) {
      if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('progress_cursor_invalid');
      ensureDirectory();
      const path = join(directory, '.cursor');
      write(path + '.tmp', String(sequence), false);
      regular(path); renameSync(path + '.tmp', path);
    },
  };
}
