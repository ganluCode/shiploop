import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openF007Fixture } from '../../helpers/planning/p05-1-f007-fixture.ts';
import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createArtifactVerifier } from '../../../packages/core/src/application/artifact-verify.ts';
import { checkFrozenDependencies } from '../../../packages/core/src/application/managed-document-dependencies.ts';
import { createPlanningDocumentSearch } from '../../../packages/core/src/adapters/fs/planning-document-search.ts';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { derivePlanningWorkspaceRelativeDir } from '../../../packages/core/src/ports/path-service.ts';
import { resolveManagedDependencies } from '../../../packages/core/src/application/managed-document-dependencies.ts';
import { bindDesignCriteria } from '../../../packages/core/src/application/design-bindings.ts';

it('does not allow one broad criterion to cover two mandatory design rules', () => {
  const docs = [{ path: 'api.md', role: 'design', content: '- 必须验证类型。\n- 禁止无版本的请求。', sha256: 'a'.repeat(64) }];
  const bind = (criteria: string[]) => bindDesignCriteria(docs, [{ id: 't', acceptance: { criteria } }], { t: ['check'] });
  expect(() => bind(['[design:api.md] 必须验证类型，禁止无版本的请求'])).toThrow('design_obligation_uncovered');
  expect(bind(['[design:api.md] 必须验证类型', '[design:api.md] 禁止无版本的请求'])).toMatchObject([
    { taskId: 't', path: 'api.md', checkKeys: ['check'] }, { taskId: 't', path: 'api.md', checkKeys: ['check'] }]);
});

it('reads explicit obligations in tables and blockquotes without promoting ordinary references', async () => {
  const content = '| 类型 | 文档 |\n|---|---|\n| 技术设计 | [API](api.md) |\n| 参考 | [设计](reference.md) |\n\n> 实现必须遵循 `ui.md`。\n\nSee [notes](notes.md).';
  const docs = await resolveManagedDependencies([{ path: 'prd.md', role: 'prd' }],
    async path => ({ content: path === 'prd.md' ? content : '# Design', sizeBytes: 100 }));
  expect(docs.map(item => item.source.path)).toEqual(['prd.md', 'api.md', 'ui.md']);
});

it('scopes pages to one project and refuses stale, unindexed, escaped and linked bodies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'planning-search-'));
  const dir = join(root, 'projects', 'project', 'documents', 'working');
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.md'), 'original');
    await writeFile(join(root, 'private.md'), 'secret');
    await symlink(join(root, 'private.md'), join(dir, 'linked.md'));
    const search = createPlanningDocumentSearch(root, 'project');
    await expect(search.request({ path: 'a.md' })).rejects.toThrow('document_not_indexed');
    await expect(search.request({ query: '', cursor: 99 })).rejects.toThrow('document_cursor_stale');
    await expect(search.request({ query: '', projectId: 'other' })).rejects.toThrow('document_search_invalid');
    expect(await search.request({ query: '' })).toMatchObject({ results: [{ path: 'a.md' }], nextCursor: null });
    await expect(search.request({ path: 'linked.md' })).rejects.toThrow('document_not_indexed');
    await expect(search.request({ path: '../../../../private.md' })).rejects.toThrow('document_not_indexed');
    await writeFile(join(dir, 'a.md'), 'changed');
    await expect(search.request({ path: 'a.md' })).rejects.toThrow('document_changed');
    expect(search.opened.size).toBe(0);
    const repo = join(root, derivePlanningWorkspaceRelativeDir('project', 'feature'));
    await mkdir(join(repo, 'docs'), { recursive: true });
    await writeFile(join(repo, 'docs/api.md'), '# Interface');
    const combined = createPlanningDocumentSearch(root, 'project', 'feature');
    expect(await combined.request({ query: 'interface' })).toMatchObject({ results: [{ path: 'repository/docs/api.md' }] });
    expect(await combined.request({ path: 'repository/docs/api.md' })).toMatchObject({ content: '# Interface' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('reports missing dependencies in legacy frozen inputs without rewriting them', async () => {
  const snapshot = JSON.stringify({ source: 'managed-project-documents', documents: [
    { role: 'prd', path: 'features/f.md', required: true, content: '设计：`../design.md`', sizeBytes: 24 },
  ] });
  await expect(checkFrozenDependencies(snapshot)).rejects.toMatchObject({
    details: { source: 'features/f.md', target: 'design.md', reason: 'managed_document_dependency_missing' },
  });
});

it('freezes explicit design dependencies transitively and blocks incomplete planning inputs', async () => {
  const f = await openF007Fixture({ prefix: 'managed-design-' });
  try {
    const owner = createLocalOwnerPrincipal();
    const docs = f.core.managedDocuments;
    const write = (path: string, content: string) => docs.writeDraft(owner, f.projectId, { path, content });
    const capture = () => docs.capture(owner, f.projectId, f.featureId);
    const path = 'phases/p07/features/f02.md';
    await write(path, '- 设计：`../technical-design.md`、`../database-er-design.md`\n- 参考：[说明](other.md)\n\n```md\n设计：`fake.md`\n```');
    createSqliteAtomicCommandStore(f.session).transact('test.bind-documents', tx =>
      tx.bindFeatureDocuments!(f.projectId, f.featureId, [{ path, role: 'prd' }]));
    await write('phases/p07/technical-design.md', '设计：[UI](ui/作品%20详情.md#正文)');
    await write('phases/p07/database-er-design.md', '设计：`technical-design.md`');
    await expect(capture()).rejects.toThrow(/managed_document_dependency_missing.*作品 详情/);
    const ui = await write('phases/p07/ui/作品 详情.md', '设计：`../technical-design.md`');
    const result = await capture();
    expect(result.documents.map(d => d.path)).toEqual([path, 'phases/p07/technical-design.md',
      'phases/p07/database-er-design.md', 'phases/p07/ui/作品 详情.md']);
    expect((await capture()).context.contentHash).toBe(result.context.contentHash);
    await docs.writeDraft(owner, f.projectId, { path: ui.path, expectedHash: ui.sha256, content: '设计：`../../../../escape.md`' });
    await expect(capture()).rejects.toThrow(/managed_document_dependency_invalid/);
  } finally { await f.close(); }
}, 60000);

it('keeps editable PRDs outside Git and automatically reuses or publishes immutable document versions', async () => {
  const f = await openF007Fixture({ prefix: 'managed-documents-' });
  try {
    const owner = createLocalOwnerPrincipal();
    const docs = f.core.managedDocuments;
    const location = await docs.locations(owner, f.projectId);
    expect(location.workingDirectory).not.toContain(f.box.repoDirA);
    await docs.writeDraft(owner, f.projectId, { path: 'prd/example.md', content: '# PRD\nversion one' });
    const ui = join(location.workingDirectory, 'ui');
    await mkdir(ui);
    for (let i = 0; i < 530; i++) await writeFile(join(ui, i + '.md'), '# UI');
    createSqliteAtomicCommandStore(f.session).transact('test.bind-documents', tx =>
      tx.bindFeatureDocuments!(f.projectId, f.featureId, [{ path: 'prd/example.md', role: 'prd' }]));
    const first = await docs.capture(owner, f.projectId, f.featureId);
    const second = await docs.capture(owner, f.projectId, f.featureId);
    const catalogSnapshot = await createArtifactVerifier({ artifacts: f.core.artifactStore, files: f.core.artifactFileStore,
      limits: { maxReadBytes: 2097152 } }).readVerifiedContent(f.projectId, first.context.artifactId);
    const drift = () => docs.changes(f.projectId, f.featureId, new TextDecoder().decode(catalogSnapshot.content));
    expect((await drift()).changes).toEqual([]);
    await writeFile(join(ui, 'other.md'), 'Feature: another');
    expect((await drift()).changes).toEqual([]);
    expect((await drift()).additions).toContain('ui/other.md');
    await writeFile(join(ui, 'new.md'), 'PRD: `../prd/example.md`');
    expect((await drift()).changes).toMatchObject([{ path: 'ui/new.md', previous: null }]);
    expect(second.documents[0]).toEqual(first.documents[0]);
    expect(first.documents[0].version).toBe(1);
    expect(readFileSync(join(location.workingDirectory, 'prd/example.md'), 'utf8')).toContain('version one');
    await docs.writeDraft(owner, f.projectId, { path: 'prd/example.md', content: '# PRD\nversion two', expectedHash: first.documents[0].sha256 });
    const third = await docs.capture(owner, f.projectId, f.featureId);
    expect(third.documents[0].version).toBe(2);
    expect(third.documents[0].documentId).toBe(first.documents[0].documentId);
    expect(first.documents[0].content).toContain('version one');
    const verified = await createArtifactVerifier({ artifacts: f.core.artifactStore, files: f.core.artifactFileStore,
      limits: { maxReadBytes: 2097152 } }).readVerifiedContent(f.projectId, first.context.artifactId);
    expect(JSON.parse(new TextDecoder().decode(verified.content)).documents[0].content).toContain('version one');
    await expect(docs.writeDraft(owner, f.projectId, { path: '../escape.md', content: 'bad' })).rejects.toThrow();
    await expect(docs.writeDraft(owner, f.projectId, { path: 'prd/example.md', content: 'overwrite' })).rejects.toThrow();
    const racing = await Promise.allSettled([
      docs.writeDraft(owner, f.projectId, { path: 'prd/example.md', content: '# writer A', expectedHash: third.documents[0].sha256 }),
      docs.writeDraft(owner, f.projectId, { path: 'prd/example.md', content: '# writer B', expectedHash: third.documents[0].sha256 }),
    ]);
    expect(racing.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(racing.filter(result => result.status === 'rejected')).toHaveLength(1);
  } finally { await f.close(); }
}, 60000);
