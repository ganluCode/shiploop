import { createHash } from 'node:crypto';
import { Lexer, type Token } from 'marked';
import { PublicError } from '../ports/commands.js';

export type DesignBinding = {
  taskId: string; path: string; documentHash: string; criterion: string; criterionId: string; checkKeys: string[];
};
type Source = { path: string; role: string; content: string; sha256: string };
export const criterionId = (criterion: string) => createHash('sha256').update(criterion).digest('hex').slice(0, 16);

/** Normalize structured authoring input at the boundary of the v1 Task schema. */
export function normalizeDesignCriterion(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && Object.keys(value).sort().join() === 'documentPath,requirement') {
    const { documentPath, requirement } = value as Record<string, unknown>;
    if (typeof documentPath === 'string' && documentPath.endsWith('.md') && !documentPath.includes(']')
      && typeof requirement === 'string' && requirement.trim()) return '[design:' + documentPath + '] ' + requirement.trim();
  }
  throw new PublicError('invalid_input', 'ManagedDocuments.capture', 'design_criterion_invalid',
    { details: { reason: 'design_criterion_invalid' } });
}

// Preserve explicit normative sentences verbatim so approval can audit coverage without a language model.
export function obligations(markdown: string) {
  const result = new Set<string>();
  function visit(tokens: Token[]) {
    for (const token of tokens) {
      if (token.type === 'list') { for (const item of token.items) visit(item.tokens); continue; }
      if (token.type === 'blockquote') { visit(token.tokens ?? []); continue; }
      const lines: string[] = token.type === 'table'
        ? token.rows.flatMap((row: { text: string }[]) => row.map(cell => cell.text))
        : token.type === 'paragraph' || token.type === 'text' ? token.text.split(/\n|。|；|\.\s+/) : [];
      for (const line of lines) {
        const text = line.replaceAll('**', '').trim();
        if (/必须|不得|禁止|务必|\b(?:must|shall)\b/i.test(text)) result.add(text);
      }
    }
  }
  visit(Lexer.lex(markdown));
  return [...result];
}

export function bindDesignCriteria(docs: readonly Source[], tasks: readonly {
  id: string; acceptance: { criteria: readonly string[] }
}[], checks: Readonly<Record<string, readonly string[]>>) {
  const bindings: DesignBinding[] = [];
  function reject(reason: string, path: string) {
    return new PublicError('invalid_input', 'ManagedDocuments.capture', reason, { details: { reason, path } });
  }
  for (const task of tasks) {
    for (const criterion of task.acceptance.criteria) {
      if (!criterion.startsWith('[design:')) continue;
      const doc = docs.find(d => criterion.startsWith('[design:' + d.path + '] '));
      if (!doc || !criterion.slice(doc.path.length + 10).trim()) throw reject('design_document_unbound', doc?.path ?? '');
      const checkKeys = checks[task.id];
      if (!checkKeys?.length) throw reject('design_checks_missing', doc.path);
      const id = criterionId(criterion);
      if (bindings.some(item => item.taskId === task.id && item.criterionId === id)) throw reject('design_criterion_duplicate', doc.path);
      bindings.push({ taskId: task.id, path: doc.path, documentHash: doc.sha256, criterion,
        criterionId: id, checkKeys: [...checkKeys].sort() });
    }
  }
  for (const doc of docs.filter(item => item.role === 'design')) {
    const linked = bindings.filter(item => item.path === doc.path);
    if (!linked.length) throw reject('design_criterion_missing', doc.path);
    const used = new Set<string>();
    for (const text of obligations(doc.content).sort((a,b) => b.length - a.length)) {
      const match = linked.find(item => !used.has(item.criterionId) && item.criterion.includes(text));
      if (!match) throw reject('design_obligation_uncovered', doc.path);
      used.add(match.criterionId);
    }
  }
  return bindings;
}
