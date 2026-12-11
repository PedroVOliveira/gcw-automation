import type {
  SessionEndReason,
  SessionSnapshot,
} from "../core/session-snapshot.js";
import type { ControllerMode, SessionState } from "../ui/server.js";

export type SessionCommand = "pause" | "resume" | "stop" | "force-stop";

/** The subset of Electron's MenuItemConstructorOptions the tray uses. */
export interface TrayMenuItem {
  label?: string;
  type?: "separator";
  enabled?: boolean;
  click?: () => void;
}

export interface TrayMenuActions {
  send(command: SessionCommand): void;
  openPanel(): void;
}

const STATE_LABELS: Record<ControllerMode, string> = {
  idle: "Ocioso",
  running: "Executando",
  pausing: "Pausando após esta run...",
  paused: "Pausado",
  stopping: "Parando após esta run...",
  recording: "Gravando",
};

const RESULT_LABELS: Record<SessionEndReason, string> = {
  "goal-reached": "Meta de runs concluída",
  "stopped-on-its-own": "A automação parou sozinha",
  "stopped-by-user": "Parada pelo usuário",
  "server-maintenance": "Parada por manutenção do servidor",
};

const SEPARATOR: TrayMenuItem = { type: "separator" };

function info(label: string): TrayMenuItem {
  return { label, enabled: false };
}

function describeRun(session: SessionSnapshot): string | null {
  if (session.currentRun === null) {
    return null;
  }
  return session.targetRuns === null
    ? `Run ${session.currentRun} (infinito)`
    : `Run ${session.currentRun} de ${session.targetRuns}`;
}

function describeStatus(
  mode: ControllerMode,
  session: SessionSnapshot,
): TrayMenuItem[] {
  const state = session.endReason
    ? RESULT_LABELS[session.endReason]
    : STATE_LABELS[mode];
  const run = describeRun(session);
  return [
    info(`${session.characterName} · ${session.workflowLabel}`),
    info(run ? `${state} · ${run}` : state),
    info(
      `Vitórias ${session.victories} · Derrotas ${session.defeats} · Falhas ${session.failures}`,
    ),
  ];
}

function describeControls(
  mode: ControllerMode,
  actions: TrayMenuActions,
): TrayMenuItem[] {
  const isPaused = mode === "paused";
  const isStopping = mode === "stopping";
  return [
    {
      label: isPaused ? "Retomar" : "Pausar",
      enabled: isPaused || mode === "running",
      click: () => actions.send(isPaused ? "resume" : "pause"),
    },
    {
      label: isStopping ? "Forçar parada agora" : "Parar",
      enabled: mode !== "idle",
      click: () => actions.send(isStopping ? "force-stop" : "stop"),
    },
  ];
}

export function buildTrayMenu(
  { mode, session }: SessionState,
  actions: TrayMenuActions,
): TrayMenuItem[] {
  const openPanel: TrayMenuItem = {
    label: "Abrir painel",
    click: () => actions.openPanel(),
  };
  if (!session) {
    return [openPanel];
  }
  return [
    ...describeStatus(mode, session),
    SEPARATOR,
    ...(session.endReason ? [] : describeControls(mode, actions)),
    openPanel,
  ];
}
