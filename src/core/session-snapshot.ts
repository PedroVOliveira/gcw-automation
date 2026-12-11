export type SessionEndReason =
  | "goal-reached"
  | "stopped-on-its-own"
  | "stopped-by-user"
  | "server-maintenance";

export interface SessionSnapshot {
  readonly characterName: string;
  readonly workflowLabel: string;
  /** Null until the first run starts. */
  readonly currentRun: number | null;
  /** Null when running without a run limit. */
  readonly targetRuns: number | null;
  readonly victories: number;
  readonly defeats: number;
  readonly failures: number;
  /** Null while the session is still alive. */
  readonly endReason: SessionEndReason | null;
}
