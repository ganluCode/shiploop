export interface FaultManifest {
  protocol: 'claude-fake-v1'; root: string; cwd: string; budgetMs: number;
  hookPort: number; hookToken: string; scenario: string; nativeSessionId: string;
  promptPath: string; projectRulesPath: string;
}
export function validateManifest(value: unknown): Readonly<FaultManifest>;
export function main(manifestPath: string, role?: 'cli' | 'tool'): Promise<void>;
