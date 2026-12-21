import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { validateManagedDocumentSources } from '../../ports/managed-documents.js';

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function createManagedDocumentDrafts(dataRoot: string) {
  const area = 'working';
  const root = (projectId: string) => join(dataRoot, 'projects', projectId, 'documents', area);
  async function target(projectId: string, path: string, create: boolean): Promise<string> {
    validateManagedDocumentSources([{ path, role: 'prd' }]);
    let current = dataRoot;
    for (const part of ['projects', projectId, 'documents', area, ...path.split('/').slice(0, -1)]) {
      current = join(current, part);
      if (create) await mkdir(current, { mode: 0o700 }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('managed_document_path_rejected');
    }
    return join(root(projectId), path);
  }
  async function read(projectId: string, path: string, repository?: string) {
    let filename: string;
    if (repository) {
      validateManagedDocumentSources([{ path, role: 'design' }]);
      let current = repository;
      for (const part of path.split('/').slice(0, -1)) {
        current = join(current, part);
        if (!(await lstat(current)).isDirectory()) throw new Error('managed_document_path_rejected');
      }
      filename = join(repository, path);
    } else filename = await target(projectId, path, false);
    const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 262144) throw new Error('managed_document_size_or_path');
      const bytes = Buffer.alloc(262145);
      let size = 0;
      while (size < bytes.length) {
        const result = await file.read(bytes, size, bytes.length - size, size);
        if (!result.bytesRead) break;
        size += result.bytesRead;
      }
      if (size > 262144) throw new Error('managed_document_size_or_path');
      const after = await file.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('managed_document_changed_during_read');
      const body = bytes.subarray(0, size);
      return { content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body), sha256: digest(body), sizeBytes: size };
    } finally { await file.close(); }
  }
  async function* paths(projectId: string, repository?: string): AsyncGenerator<string> {
      const directories = [repository ? 'docs/' : ''];
      for (const directory of directories) {
        const placeholder = directory + 'index.md';
        let folder: string;
        if (repository) {
          folder = repository;
          for (const part of directory.split('/').slice(0, -1)) {
            folder = join(folder, part);
            const stat = await lstat(folder).catch(error => {
              if (error.code === 'ENOENT' && directory === 'docs/') return null;
              throw error;
            });
            if (!stat || !stat.isDirectory()) return;
          }
        } else folder = dirname(await target(projectId, placeholder, false));
        const dir = await readdir(folder, { withFileTypes: true });
        for (const entry of dir.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
          const path = directory + entry.name;
          if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()
            || /[\\\x00-\x1f]/.test(path)) continue;
          if (entry.isDirectory() && path.length < 504) {
            if (directories.length >= 8192) throw new Error('document_directory_limit');
            directories.push(path + '/');
          }
          if (entry.isFile() && path.endsWith('.md') && path.length <= 512) yield path;
        }
      }
  }
  return { root, read, paths,
    async discover(projectId: string) {
      const found: string[] = [];
      for await (const path of paths(projectId)) {
        if (found.length === 65536) throw new Error('managed_document_catalog_limit');
        found.push(path);
      }
      return { paths: found, truncated: false };
    },
    async ensure(projectId: string) { await target(projectId, 'README.md', true); return root(projectId); },
    async write(projectId: string, path: string, content: string, expectedHash?: string) {
      const bytes = Buffer.from(content, 'utf8');
      if (bytes.length > 262144) throw new Error('managed_document_size_limit');
      const final = await target(projectId, path, true);
      let previous: Awaited<ReturnType<typeof read>> | undefined;
      try { previous = await read(projectId, path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const sha256 = digest(bytes);
      if (previous?.sha256 === sha256) return { path, sha256, status: 'unchanged' as const };
      if (previous ? expectedHash !== previous.sha256 : expectedHash !== undefined) throw new Error('managed_document_changed');
      const temporary = join(dirname(final), '.document-' + randomUUID());
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await file.writeFile(bytes); await file.sync(); await file.close();
        if (previous) {
          if ((await read(projectId, path)).sha256 !== previous.sha256) throw new Error('managed_document_changed');
          await rename(temporary, final);
        } else {
          // Copying a new draft must not overwrite another writer's newly created file.
          const { link } = await import('node:fs/promises');
          await link(temporary, final);
        }
        return { path, sha256, status: previous ? 'updated' as const : 'created' as const };
      } finally { await file.close().catch(() => {}); await rm(temporary, { force: true }); }
    } };
}
