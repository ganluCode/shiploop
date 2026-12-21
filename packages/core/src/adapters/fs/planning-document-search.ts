import { createManagedDocumentDrafts } from './managed-document-drafts.js';
import { join } from 'node:path';
import { lstat } from 'node:fs/promises';
import { derivePlanningWorkspaceRelativeDir } from '../../ports/path-service.js';

export function createPlanningDocumentSearch(root: string, projectId: string, featureId?: string) {
  const files = createManagedDocumentDrafts(root);
  const repository = featureId ? join(root, derivePlanningWorkspaceRelativeDir(projectId, featureId)) : undefined;
  async function verifyRepository() {
    if (!featureId) throw new Error('document_repository_unbound');
    let current = root;
    for (const part of derivePlanningWorkspaceRelativeDir(projectId, featureId).split('/')) {
      current = join(current, part);
      if (!(await lstat(current)).isDirectory()) throw new Error('document_repository_invalid');
    }
  }
  async function* paths() {
    for await (const path of files.paths(projectId)) {
      if (!path.startsWith('repository/')) yield path;
    }
    if (repository) {
      await verifyRepository();
      for await (const path of files.paths(projectId, repository)) {
        if (path.length <= 501) yield 'repository/' + path;
      }
    }
  }
  async function read(path: string) {
    if (!path.startsWith('repository/') || !repository) return files.read(projectId, path);
    await verifyRepository();
    return files.read(projectId, path.slice(11), repository);
  }
  const opened = new Map<string, { path: string; role: 'design'; required: false; content: string; sizeBytes: number; sha256: string }>();
  const indexed = new Map<string, string>();
  let used = 0;
  let cursor = 0;
  let query: string | undefined;
  let iterator: AsyncGenerator<string> | undefined;
  let busy = false;
  return {
    opened,
    async request(value: unknown) {
      if (!value || typeof value !== 'object' || busy) throw new Error('document_search_invalid');
      const input = value as Record<string, unknown>;
      busy = true;
      try {
        if (typeof input.path === 'string') {
          const path = input.path;
          if (Object.keys(input).length !== 1 || !indexed.has(path)) throw new Error('document_not_indexed');
          if (opened.has(path)) return opened.get(path);
          const body = await read(path);
          if (body.sha256 !== indexed.get(path)) throw new Error('document_changed');
          if (opened.size >= 64 || used + body.sizeBytes > 1048576) throw new Error('document_read_limit');
          const doc = { ...body, path, role: 'design' as const, required: false as const };
          opened.set(path, doc);
          used += body.sizeBytes;
          return doc;
        }
        if (typeof input.query !== 'string' || input.query.length > 128
          || Object.keys(input).some(key => key !== 'query' && key !== 'cursor')) throw new Error('document_search_invalid');
        if (input.cursor === undefined || input.cursor === 0) {
          query = input.query;
          cursor = 0;
          iterator = paths();
        } else if (input.cursor !== cursor || query !== input.query || !iterator) throw new Error('document_cursor_stale');
        const results = [];
        let unavailable = 0;
        const needle = input.query.toLowerCase();
        for (let scanned = 0; scanned < 64 && results.length < 20; scanned++) {
          const next = await iterator.next();
          if (next.done) {
            iterator = undefined;
            return { results, unavailable, nextCursor: null };
          }
          cursor++;
          const path = next.value;
          const body = await read(path).catch(() => null);
          if (!body) { unavailable++; continue; }
          if (!path.toLowerCase().includes(needle) && !body.content.toLowerCase().includes(needle)) continue;
          if (indexed.size >= 8192 && !indexed.has(path)) throw new Error('document_index_limit');
          indexed.set(path, body.sha256);
          results.push({ path, sha256: body.sha256, sizeBytes: body.sizeBytes,
            title: body.content.match(/^#\s+(.{1,120})/m)?.[1] ?? null });
        }
        return { results, unavailable, nextCursor: cursor };
      } finally { busy = false; }
    },
  };
}
