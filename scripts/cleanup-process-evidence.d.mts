export function processOnly(body: unknown): boolean;

export function collectProcessEvidence(options: {
  root: string;
  operationId: string;
  apply?: boolean;
  compact?: boolean;
  now?: number;
  livePids?: Set<number>;
  liveGroups?: Set<number>;
  report?: (message: string) => void;
}): Promise<{ candidates: number; deleted: number }>;
