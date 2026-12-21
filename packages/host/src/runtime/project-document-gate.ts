import { createHash } from 'node:crypto';
import { normalizeDesignCriterion } from 'shiploop-core';
import type { PiSubmissionToolDefinition } from './pi-adapter.js';
import type { ProjectDocumentSnapshot } from './production-project-documents.js';

const readOnly = new Set(['read_file', 'list_files', 'search_files', 'search_content',
  'read_project_instructions', 'read_required_input', 'report_input_blocked', 'search_project_documents']);

export function createProjectDocumentGate(snapshot: ProjectDocumentSnapshot, criteria: string[] = [],
  review?: ReturnType<typeof import('./design-review.js').createDesignReview>) {
  for (const doc of snapshot.documents) {
    if (criteria.some(item => item.startsWith('[design:' + doc.path + '] '))) doc.required = true;
  }
  const missing = new Set(snapshot.documents.filter(doc => doc.required).map(doc => doc.path));
  const seen = new Set<string>();
  return {
    review,
    missing: () => [...missing],
    wrap(tool: PiSubmissionToolDefinition, record: (key: string) => void): PiSubmissionToolDefinition {
      if (readOnly.has(tool.name)) return tool;
      return { ...tool, async execute(id, params, signal) {
        if (tool.name === 'read_project_document') {
          const result = await tool.execute(id, params, signal) as { content: { text: string }[] };
          signal?.throwIfAborted();
          const doc = snapshot.documents.find(item => item.path === (params as { path: string }).path);
          const text = result.content[0]?.text;
          if (!doc || typeof text !== 'string' || Buffer.byteLength(text) !== doc.sizeBytes
            || createHash('sha256').update(text).digest('hex') !== doc.sha256) throw new Error('project_document_integrity');
          if (!seen.has(doc.path)) {
            record(createHash('sha256').update(doc.path).digest('hex') + ':' + doc.sha256);
            seen.add(doc.path);
            missing.delete(doc.path);
          }
          return result;
        }
        if (missing.size) throw new Error('project_document_read_required: read_project_document ' + JSON.stringify([...missing]));
        if (tool.name !== 'review_design' && tool.name !== 'report_work_outcome') review?.reset();
        if (tool.name === 'planning_candidate_submit' && snapshot.source === 'managed-project-documents') {
          const candidate = JSON.parse((params as { candidate: string }).candidate);
          const criteria: string[] = candidate.plan.tasks.flatMap((task: { acceptance: { criteria: unknown[] } }) =>
            task.acceptance.criteria.map(normalizeDesignCriterion));
          for (const doc of snapshot.documents) {
            const prefix = '[design:' + doc.path + '] ';
            const linked = criteria.some(item => item.startsWith(prefix) && item.slice(prefix.length).trim());
            if (doc.required && doc.role === 'design' && !linked) throw new Error('design_criterion_missing: ' + prefix);
            if (linked && !seen.has(doc.path)) throw new Error('project_document_read_required: ' + doc.path);
          }
          for (const item of criteria.filter(item => item.startsWith('[design:'))) {
            if (!snapshot.documents.some(doc => item.startsWith('[design:' + doc.path + '] ')))
              throw new Error('design_document_unbound');
          }
        }
        return tool.execute(id, params, signal);
      } };
    },
  };
}
