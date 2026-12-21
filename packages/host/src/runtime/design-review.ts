import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { PiSubmissionToolDefinition } from './pi-adapter.js';
import { productionFilePath } from './production-pi-tools.js';
import { localTaskChecks, type ConfirmedTaskVerificationPolicy } from 'shiploop-core';

export function designReviewInput(snapshot: { task?: { acceptance?: { criteria?: string[] } }; taskId?: string;
  checkPolicy?: { copy?: ConfirmedTaskVerificationPolicy } }, featureId: string) {
  const criteria = (snapshot.task?.acceptance?.criteria ?? []).filter(item => item.startsWith('[design:'));
  const targets = localTaskChecks(snapshot.checkPolicy?.copy ?? {}, snapshot.taskId, featureId)
    .filter(check => check.required && /(?:^|\/)scoped-check\.js$/.test(check.argv[1] ?? ''))
    .flatMap(check => check.argv.slice(3).map(path => check.cwdRef ? check.cwdRef + '/' + path : path));
  return { criteria, targets };
}

async function witness(cwd: string, path: string, excerpt: string) {
  if (typeof excerpt !== 'string' || excerpt.trim().length < 8 || excerpt.length > 1024
    || typeof path !== 'string' || path.split('/').some(part => !part || part.startsWith('.') || part === 'node_modules'))
    throw new Error('design_review_invalid_reference');
  const file = await open(await productionFilePath(cwd, path, false), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2097152) throw new Error('design_review_file_invalid');
    const body = await file.readFile('utf8');
    if (!body.includes(excerpt)) throw new Error('design_review_excerpt_missing');
    return createHash('sha256').update(path).update(body).digest('hex');
  } finally { await file.close(); }
}

export function createDesignReview(cwd: string, criteria: readonly string[], targets: readonly string[] = []) {
  const items = criteria.filter(item => item.startsWith('[design:'));
  const results = new Map<number, string>();
  const assertions = new Map<number, string>();
  const tool: PiSubmissionToolDefinition = {
    name: 'review_design', label: '设计符合性复核', executionMode: 'sequential',
    description: 'After the last edit or command compare each indexed design requirement to the implementation. Report pass with exact implementation and test excerpts, or mismatch with a reason. Never include secrets.',
    parameters: { type: 'object', additionalProperties: false, required: ['index', 'status', 'reason'],
      properties: { index: { type: 'integer', minimum: 1, maximum: items.length }, status: { type: 'string', enum: ['pass', 'mismatch'] },
        reason: { type: 'string', minLength: 8, maxLength: 512 }, implementation: { type: 'string' },
        excerpt: { type: 'string' }, test: { type: 'string' }, assertion: { type: 'string' } } },
    async execute(_id, params) {
      const { index, status, reason, implementation, excerpt, test, assertion } = params as {
        index: number; status: string; reason: string; implementation: string; excerpt: string; test: string; assertion: string };
      if (!Number.isInteger(index) || !items[index - 1] || typeof reason !== 'string' || reason.trim().length < 8
        || !['pass','mismatch'].includes(status)) throw new Error('design_review_invalid');
      results.delete(index);
      assertions.delete(index);
      const hash = createHash('sha256');
      if (status === 'pass') {
        if (implementation === test || !/(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:spec|test)\./i.test(test))
          throw new Error('design_review_test_required');
        if (targets.length && !targets.includes(test)) throw new Error('design_review_test_not_bound');
        const source = await witness(cwd, implementation, excerpt);
        const suite = await witness(cwd, test, assertion);
        const key = assertion.replace(/\s+/g, '').replace(/;+$/, '');
        if ([...assertions.values()].includes(key)) throw new Error('design_review_duplicate_assertion');
        assertions.set(index, key);
        hash.update(JSON.stringify([source, suite, excerpt.trim(), key]));
      }
      results.set(index, status + ':' + hash.digest('hex'));
      return { content: [{ type: 'text', text: status === 'pass' ? 'Evidence recorded' : 'Mismatch recorded. Correct and review again.' }] };
    },
  };
  return { tool, items, reset: () => { results.clear(); assertions.clear(); },
    evidence: () => items.map((item, index) => createHash('sha256').update(item).digest('hex') + ':'
      + (results.get(index + 1) ?? 'missing')) };
}
