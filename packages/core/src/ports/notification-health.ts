/** Operational observations only; notification health never authorizes execution. */
export interface NotificationHealth {
  readonly health: 'idle' | 'healthy' | 'degraded';
  readonly consecutiveFailures: number;
  readonly lastFailureStage: 'projection' | 'delivery' | null;
  readonly blockedSequence: number | null;
  readonly lastScannedSequence: number | null;
  readonly lastSuccessfulRoundAtUtcMs: number | null;
  readonly lastRoundAtUtcMs: number | null;
  readonly moreEventsAvailable: boolean;
}
