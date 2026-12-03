import { validateWorkOutcome } from 'shiploop-core';
import type { WorkOutcome } from 'shiploop-core';
import type { PiSubmissionToolDefinition } from './pi-adapter.js';
/** Invocation-local result channel. No owner commands, paths, credentials or budget writes. */
export function createWorkOutcomeReporter() {
  let outcome: WorkOutcome | undefined;
  let closed = false;
  const tool: PiSubmissionToolDefinition = {
    name: 'report_work_outcome', label: '报告任务执行结果', executionMode: 'sequential',
    description: '结束当前编码工作前报告结果。ready_for_verification 表示提交独立验收，不代表通过；blocked 表示依赖阻塞；failed 表示未能完成。reason和dependencies仅使用稳定标识，不写秘密或路径。',
    parameters: { type: 'object', properties: { status: { type: 'string', enum: ['ready_for_verification', 'blocked', 'failed'] },
      reason: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$' },
      dependencies: { type: 'array', maxItems: 16, uniqueItems: true, items: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$' } } },
      required: ['status'], additionalProperties: false },
    async execute(_id, params) {
      if (closed) return { content: [{ type: 'text', text: 'work_outcome_closed' }], isError: true };
      try { outcome = validateWorkOutcome(params); }
      catch { return { content: [{ type: 'text', text: 'invalid_work_outcome' }], isError: true }; }
      return { content: [{ type: 'text', text: 'recorded; acceptance remains Core-owned' }] };
    },
  };
  return { tool, close: () => { closed = true; return outcome; } };
}
