import { posix } from 'node:path';
import { Lexer, type Token } from 'marked';
import { PublicError } from '../ports/commands.js';
import { validateManagedDocumentSources, type ManagedDocumentSource } from '../ports/managed-documents.js';

const label = /^(?:PRD|关联需求|设计|技术设计|数据库设计|架构设计|UI\s*设计|必读(?:文档)?|设计依赖|design(?: documents?)?|required(?: documents?)?)\s*[:：]/i;
const directive = /(?:必须|务必|应当|需要|请|须)(?:严格)?(?:遵循|遵守|阅读|依据|参照|按)|(?:must|shall|required to)\s+(?:read|follow|comply with|implement according to)\b/i;

/** Only explicit scope or a backlink to a bound document creates a hard change. */
export function relatesToPlan(content: string, path: string, featureId: string, phaseId: string, bound: ReadonlySet<string>) {
  const scope = /^(?:[-*]\s*)?(featureId|phaseId|feature|phase|功能编号|阶段编号)\s*[:：]\s*[`"']?([\w.-]+)[`"']?\s*$/gim;
  const selectors = [...content.matchAll(scope)];
  const features = selectors.filter(match => /feature|功能/i.test(match[1]!));
  if (features.length) return features.some(match => match[2] === featureId);
  if (selectors.length) return selectors.some(match => match[2] === phaseId);
  const root = posix.dirname(path);
  for (const raw of references(content)) {
    try {
      const target = decodeURIComponent(raw.split('#')[0]!);
      if (bound.has(target) || bound.has(posix.join(root, target))) return true;
    } catch { /* Malformed optional references cannot establish a binding. */ }
  }
  return false;
}

function references(markdown: string): string[] {
  const paths: string[] = [];
  function visit(tokens: Token[]) {
    for (const token of tokens) {
      if (token.type === 'list') {
        for (const item of token.items) visit(item.tokens);
      } else if (token.type === 'blockquote') {
        visit(token.tokens ?? []);
      } else if (token.type === 'table') {
        for (const row of token.rows) {
          const cells: string[] = row.map((cell: { text: string }) => cell.text.trim().replace(/\*\*/g, ''));
          const required = cells.some(cell => label.test(cell + ':'));
          if (!required && cells.some(cell => /^(参考|reference)$/i.test(cell))) continue;
          for (const [index, cell] of cells.entries()) {
            if (required || label.test(token.header[index]!.text.trim() + ':') || directive.test(cell)) {
              for (const part of Lexer.lexInline(cell)) {
                if (part.type === 'link') paths.push(part.href);
                if (part.type === 'codespan' && /\.md(?:#|$)/i.test(part.text)) paths.push(part.text);
              }
            }
          }
        }
      } else if (token.type === 'paragraph' || token.type === 'text') {
        for (const line of token.text.split('\n')) {
          const text = line.trim().replace(/\*\*/g, '');
          const explicit = label.test(text) || directive.test(text);
          if (/^(?:参考|可选|reference|optional)\s*[:：]/i.test(text)) continue;
          if (!explicit && !text.includes('](')) continue;
          for (const part of Lexer.lexInline(text)) {
            if (part.type === 'codespan' && explicit && (label.test(text) || /\.md(?:#|$)/i.test(part.text))) paths.push(part.text);
            if (part.type === 'link' && (explicit || label.test(part.text + ':'))) paths.push(part.href);
          }
        }
      }
    }
  }
  visit(Lexer.lex(markdown));
  return paths;
}

export async function resolveManagedDependencies<T extends { content: string; sizeBytes: number }>(
  sources: ManagedDocumentSource[], read: (path: string) => Promise<T>,
) {
  const queue = validateManagedDocumentSources(sources);
  const parents = new Map<string, string>();
  const result = [];
  let total = 0;
  for (const source of queue) {
    const parent = parents.get(source.path);
    const body = await read(source.path).catch(error => {
      if (!parent) throw error;
      const reason = error.code === 'ENOENT' ? 'missing' : 'unreadable';
      const code = 'managed_document_dependency_' + reason;
      throw new PublicError('invalid_input', 'ManagedDocuments.capture', `${code}: ${parent} -> ${source.path}`,
        { details: { reason: code, source: parent, target: source.path }, cause: error });
    });
    if ((total += body.sizeBytes) > 786432) throw new Error('managed_document_total_limit: ' + source.path);
    result.push({ source, body, parent });
    for (const reference of references(body.content)) {
      if (/^(?:https?:|#)/i.test(reference)) continue;
      let path: string;
      try {
        const relative = decodeURIComponent(reference.split('#')[0]!);
        if (/^(?:\/|~|[a-z][a-z0-9+.-]*:)/i.test(relative) || /[\\\x00-\x1f]/.test(relative)) throw new Error('invalid_path');
        path = posix.join(posix.dirname(source.path), relative);
        validateManagedDocumentSources([{ path, role: 'design' }]);
      } catch {
        throw new PublicError('invalid_input', 'ManagedDocuments.capture', 'managed_document_dependency_invalid: ' + source.path,
          { details: { reason: 'managed_document_dependency_invalid', source: source.path } });
      }
      if (queue.some(doc => doc.path === path)) continue;
      if (queue.length >= 16) throw new Error('managed_document_dependency_limit: ' + source.path);
      parents.set(path, source.path);
      queue.push({ path, role: 'design' });
    }
  }
  return result;
}

export async function checkFrozenDependencies(text: string) {
  const snapshot = JSON.parse(text);
  if (snapshot.source !== 'managed-project-documents') return;
  type Entry = ManagedDocumentSource & { content: string; sizeBytes: number; required: boolean };
  const required = (snapshot.documents as Entry[]).filter(entry => entry.required);
  await resolveManagedDependencies(required.map(({ path, role }) => ({ path, role })), async path => {
    const doc = required.find(item => item.path === path);
    if (!doc) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return doc;
  });
}
