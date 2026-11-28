import type { RuntimeStrategyV1 } from './settings-schema.js';

export interface ExecutionPreflightIssue {
  readonly kind: 'execution_preflight';
  readonly featureId: string;
  readonly taskId?: string;
  readonly inputPath?: string;
  readonly stage: string;
  readonly reason: string;
}

export type ExecutionPreflight = (projectId: string, featureIds: readonly string[], context?: { readonly runId?: string }) => Promise<readonly ExecutionPreflightIssue[]>;

/** Trusted, offline-only inspection. Never executes commands, refreshes auth or probes a model. */
export type ExecutionReadinessProbe = (input: {
  readonly projectId: string;
  readonly featureId: string;
  readonly sourceRoot: string;
  readonly managedContext?: string;
  readonly strategies: readonly { readonly taskId: string; readonly preferred: boolean; readonly strategy: RuntimeStrategyV1 }[];
}) => Promise<readonly Omit<ExecutionPreflightIssue, 'kind' | 'featureId'>[]>;
