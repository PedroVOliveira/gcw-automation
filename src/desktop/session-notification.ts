import type {
  SessionEndReason,
  SessionSnapshot,
} from "../core/session-snapshot.js";

export interface SessionNotification {
  readonly title: string;
  readonly body: string;
}

const NOTIFICATION_TITLES: Partial<Record<SessionEndReason, string>> = {
  "goal-reached": "Meta de runs concluída",
  "stopped-on-its-own": "A automação parou sozinha",
};

/** Returns null for the endings the user must not be notified about. */
export function buildSessionNotification(
  snapshot: SessionSnapshot,
): SessionNotification | null {
  const title = snapshot.endReason
    ? NOTIFICATION_TITLES[snapshot.endReason]
    : undefined;
  if (!title) {
    return null;
  }
  return {
    title,
    body: `${snapshot.characterName} · ${snapshot.workflowLabel}\nVitórias ${snapshot.victories} · Derrotas ${snapshot.defeats} · Falhas ${snapshot.failures}`,
  };
}
