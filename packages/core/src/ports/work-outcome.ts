import { RuntimeError } from './runtime-execution.js';
/** Model declaration, never acceptance evidence, budget authority or a stop proof. */
export type WorkOutcome = { readonly status: 'ready_for_verification' }
  | { readonly status: 'blocked' | 'failed'; readonly reason: string; readonly dependencies?: readonly string[] };
export function validateWorkOutcome(value: unknown): WorkOutcome {
  const fail = (): never => { throw new RuntimeError('protocol', 'invalid_work_outcome'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const v = value as Record<string, unknown>;
  const token = (x: unknown): x is string => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(x);
  if (v.status === 'ready_for_verification') {
    if (Object.keys(v).some(k => k !== 'status')) return fail();
    return { status: v.status };
  }
  if (!['blocked', 'failed'].includes(String(v.status)) || !token(v.reason)
    || Object.keys(v).some(k => !['status', 'reason', 'dependencies'].includes(k))) return fail();
  if (v.dependencies !== undefined && (!Array.isArray(v.dependencies) || v.dependencies.length > 16
    || !v.dependencies.every(token) || new Set(v.dependencies).size !== v.dependencies.length)) return fail();
  return { status: v.status as 'blocked' | 'failed', reason: v.reason,
    ...(v.dependencies === undefined ? {} : { dependencies: [...v.dependencies as string[]] }) };
}
