import { mkdir, mkdtemp, readFile, rm, writeFile, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createProductionFileTools, createProductionGitAgentTools, loadProductionInstructions } from '../../../packages/host/src/runtime/production-pi-tools.js';
import { discoverProjectDocuments } from '../../../packages/host/src/runtime/production-project-documents.js';

it('reads and lists pnpm dependency links inside the worktree without allowing writes or escapes', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'production-dependency-read-'));
  const outside = await mkdtemp(join(tmpdir(), 'production-dependency-outside-'));
  try {
    const installed = join(cwd, 'node_modules/.pnpm/host/node_modules/shiploop-host');
    await mkdir(join(installed, 'dist'), { recursive: true });
    await writeFile(join(installed, 'dist/index.d.ts'), 'export interface HostClient {}');
    await link(join(installed, 'dist/index.d.ts'), join(cwd, 'shared-declaration.d.ts'));
    await symlink('.pnpm/host/node_modules/shiploop-host', join(cwd, 'node_modules/shiploop-host'));
    await writeFile(join(outside, 'secret.d.ts'), 'outside');
    await symlink(outside, join(cwd, 'node_modules/escaped'));
    await symlink(outside, join(cwd, 'other'));
    await mkdir(join(cwd, '.git'));
    await writeFile(join(cwd, '.git/config'), 'private');
    await symlink('../.git', join(cwd, 'node_modules/git-data'));
    await symlink(installed, join(cwd, 'source-link'));
    const tools = createProductionFileTools({ cwd, deadline: Date.now() + 60000 });
    const read = tools.find(tool => tool.name === 'read_file')!;
    const list = tools.find(tool => tool.name === 'list_files')!;
    expect(JSON.stringify(await read.execute('read', { path: 'node_modules/shiploop-host/dist/index.d.ts' }))).toContain('HostClient');
    expect(JSON.stringify(await list.execute('list', { path: 'node_modules/shiploop-host/dist' }))).toContain('index.d.ts');
    for (const path of ['node_modules/escaped/secret.d.ts', 'other/secret.d.ts', '../secret.d.ts',
      'node_modules/git-data/config', 'source-link/dist/index.d.ts']) {
      await expect(read.execute('reject', { path })).rejects.toThrow('file_path_rejected');
    }
    await expect(list.execute('reject-list', { path: 'node_modules/git-data' })).rejects.toThrow('file_path_rejected');
    await expect(list.execute('reject-list', { path: 'node_modules/escaped' })).rejects.toThrow('file_path_rejected');
    await expect(tools.find(tool => tool.name === 'write_file')!.execute('write', {
      path: 'node_modules/shiploop-host/dist/index.d.ts', content: 'changed',
    })).rejects.toThrow('file_path_rejected');
    await expect(tools.find(tool => tool.name === 'write_file')!.execute('write-hardlink', {
      path: 'node_modules/.pnpm/host/node_modules/shiploop-host/dist/index.d.ts', content: 'changed',
    })).rejects.toThrow('file_path_rejected');
    expect(await readFile(join(installed, 'dist/index.d.ts'), 'utf8')).toContain('HostClient');
  } finally { await rm(cwd, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

it('loads only root and target-ancestor instructions, including new target directories', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'production-instructions-'));
  try {
    await mkdir(join(cwd, 'src'));
    await mkdir(join(cwd, 'other'));
    await writeFile(join(cwd, 'AGENTS.md'), 'root rules');
    await writeFile(join(cwd, 'src/AGENTS.md'), 'src rules');
    await writeFile(join(cwd, 'other/AGENTS.md'), 'unrelated rules');
    expect((await loadProductionInstructions(cwd, 'src/new/file.ts')).map(record => record.content)).toEqual(['root rules', 'src rules']);
    await expect(loadProductionInstructions(cwd, '../outside.ts')).rejects.toThrow('file_path_rejected');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('lets GitAgent read applicable instructions for its authorized target without expanding write scope', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'git-agent-instructions-'));
  try {
    await mkdir(join(cwd, 'src'));
    await writeFile(join(cwd, 'AGENTS.md'), 'root rules');
    await writeFile(join(cwd, 'src/AGENTS.md'), 'src rules');
    const tools = createProductionGitAgentTools({ cwd, deadline: Date.now() + 60000, writablePaths: ['src/conflict.ts'] });
    const instructions = tools.find(tool => tool.name === 'read_project_instructions');
    expect(instructions).toBeDefined();
    expect(JSON.stringify(await instructions!.execute('read', { path: 'src/conflict.ts' }))).toContain('src rules');
    await expect(instructions!.execute('outside', { path: 'other/file.ts' })).rejects.toThrow('git_agent_path_not_authorized');
    await expect(tools.find(tool => tool.name === 'write_file')!.execute('write', { path: 'AGENTS.md', content: 'changed' }))
      .rejects.toThrow('git_agent_path_not_authorized');
    expect(await readFile(join(cwd, 'AGENTS.md'), 'utf8')).toBe('root rules');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('indexes bounded project design documents by path and hash without reading unrelated trees', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'production-doc-index-'));
  try {
    await mkdir(join(cwd, 'docs/product'), { recursive: true });
    await mkdir(join(cwd, 'docs/architecture'), { recursive: true });
    await mkdir(join(cwd, 'docs/phases/p01/features'), { recursive: true });
    await mkdir(join(cwd, 'docs/phases/p01/designs'), { recursive: true });
    await mkdir(join(cwd, 'vendor/docs'), { recursive: true });
    await writeFile(join(cwd, 'docs/README.md'), '# index');
    await writeFile(join(cwd, 'docs/product/overview.md'), '# product');
    await writeFile(join(cwd, 'docs/architecture/overview.md'), '# architecture');
    await writeFile(join(cwd, 'docs/phases/p01/scope.md'), '# scope');
    await writeFile(join(cwd, 'docs/phases/p01/features/f01.md'), '# feature');
    await writeFile(join(cwd, 'docs/phases/p01/designs/f01.md'), '# design');
    await writeFile(join(cwd, 'vendor/docs/secret.md'), 'do not index');
    const entries = await discoverProjectDocuments(cwd);
    expect(entries.map(entry => entry.path)).toEqual([
      'docs/README.md',
      'docs/architecture/overview.md',
      'docs/phases/p01/designs/f01.md',
      'docs/phases/p01/features/f01.md',
      'docs/phases/p01/scope.md',
      'docs/product/overview.md',
    ]);
    expect(entries.every(entry => /^[a-f0-9]{64}$/.test(entry.sha256))).toBe(true);
    expect(entries.some(entry => entry.path.includes('vendor'))).toBe(false);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('patches exact text, rejects ambiguous/stale edits and leaves the file intact', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'production-tools-'));
  try {
    await writeFile(join(cwd, 'code.ts'), 'one\none\ntwo\n');
    const tools = createProductionFileTools({ cwd, deadline: Date.now() + 60000 });
    const patch = tools.find(tool => tool.name === 'edit_file')!;
    await expect(patch.execute('a', { path: 'code.ts', oldText: 'one', newText: 'new' })).rejects.toThrow('edit_match_ambiguous');
    await patch.execute('b', { path: 'code.ts', oldText: 'two', newText: 'three' });
    expect(await readFile(join(cwd, 'code.ts'), 'utf8')).toBe('one\none\nthree\n');
    await expect(patch.execute('c', { path: 'code.ts', oldText: 'three', newText: 'four', expectedHash: '0'.repeat(64) })).rejects.toThrow('edit_content_changed');
    const read = tools.find(tool => tool.name === 'read_file')!;
    const result = await read.execute('d', { path: 'code.ts' });
    expect(JSON.stringify(result)).toContain('three');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('publishes the file hash to the model and treats an empty optional hash as absent', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'git-agent-edit-hash-'));
  try {
    const path = 'conflict.md', original = '<<<<<<< HEAD\none\n=======\ntwo\n>>>>>>> other\n';
    await writeFile(join(cwd, path), original);
    const tools = createProductionGitAgentTools({ cwd, deadline: Date.now() + 60000, writablePaths: [path] });
    const read = tools.find(tool => tool.name === 'read_file')!;
    const edit = tools.find(tool => tool.name === 'edit_file')!;
    const hash = createHash('sha256').update(original).digest('hex');
    const response = await read.execute('read', { path }) as { content: unknown };
    expect(JSON.stringify(response.content)).toContain(hash);
    await edit.execute('edit', { path, oldText: '<<<<<<< HEAD\n', newText: '', expectedHash: '' });
    expect(await readFile(join(cwd, path), 'utf8')).toBe(original.replace('<<<<<<< HEAD\n', ''));
    await expect(edit.execute('stale', { path, oldText: '=======\n', newText: '', expectedHash: hash })).rejects.toThrow('edit_content_changed');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
