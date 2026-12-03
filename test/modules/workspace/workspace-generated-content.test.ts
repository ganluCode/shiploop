import { expect, it } from 'vitest';
import { isRegenerableWorkspacePath } from '../../../packages/core/src/ports/workspace-generated-content.ts';

const tracked = new Set(['packages/core/package.json', 'packages/host/package.json']);
it.each(['packages/core/dist/index.js', 'packages/host/dist/native/writer-lock.node', 'packages/core/out/main.js', 'packages/core/coverage/lcov.info'])
  ('recognizes package output only beneath a tracked package manifest: %s', path => {
    expect(isRegenerableWorkspacePath(path, tracked)).toBe(true);
    expect(isRegenerableWorkspacePath(path)).toBe(false);
  });
it.each(['packages/unknown/dist/private.bin', 'packages/core/.env', 'packages/core/config/local.json', 'packages/core/release/output.bin',
  'packages/core/src/dist/data.json', 'packages/core/dist/../private.bin', '/packages/core/dist/file.js', 'packages/core//dist/file.js', 'packages/../dist/a'])
  ('protects unknown contents and unsafe paths: %s', path => expect(isRegenerableWorkspacePath(path, tracked)).toBe(false));
it.each(['dist/index.js', 'out/index.js', 'coverage/lcov.info', 'packages/core/.DS_Store'])
  ('keeps existing root build outputs and Finder metadata behavior: %s', path => expect(isRegenerableWorkspacePath(path)).toBe(true));
