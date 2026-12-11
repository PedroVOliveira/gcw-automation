import { contextBridge, ipcRenderer } from "electron";

interface StageRectPayload {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface GameAudioPayload {
  readonly volume?: number;
  readonly muted?: boolean;
}

const IPC_CHANNELS = {
  setStageBounds: "gcw:stage-bounds",
  setGameVisible: "gcw:game-visible",
  reloadGame: "gcw:reload-game",
  openGameDevTools: "gcw:open-game-devtools",
  setGameAudio: "gcw:game-audio",
  enterBackgroundMode: "gcw:enter-background-mode",
  exitBackgroundMode: "gcw:exit-background-mode",
} as const;

contextBridge.exposeInMainWorld("gcwDesktop", {
  isElectron: true as const,
  setStageBounds(rect: StageRectPayload): void {
    if (!rect || typeof rect !== "object") {
      return;
    }
    ipcRenderer.send(IPC_CHANNELS.setStageBounds, {
      x: Number(rect.x) || 0,
      y: Number(rect.y) || 0,
      width: Number(rect.width) || 0,
      height: Number(rect.height) || 0,
    });
  },
  setGameVisible(visible: boolean): void {
    ipcRenderer.send(IPC_CHANNELS.setGameVisible, Boolean(visible));
  },
  reloadGame(): void {
    ipcRenderer.send(IPC_CHANNELS.reloadGame);
  },
  openGameDevTools(): void {
    ipcRenderer.send(IPC_CHANNELS.openGameDevTools);
  },
  setGameAudio(payload: GameAudioPayload): void {
    if (!payload || typeof payload !== "object") {
      return;
    }
    const next: { volume?: number; muted?: boolean } = {};
    if (typeof payload.volume === "number" && Number.isFinite(payload.volume)) {
      next.volume = Math.min(100, Math.max(0, Math.round(payload.volume)));
    }
    if (typeof payload.muted === "boolean") {
      next.muted = payload.muted;
    }
    ipcRenderer.send(IPC_CHANNELS.setGameAudio, next);
  },
  enterBackgroundMode(): void {
    ipcRenderer.send(IPC_CHANNELS.enterBackgroundMode);
  },
  exitBackgroundMode(): void {
    ipcRenderer.send(IPC_CHANNELS.exitBackgroundMode);
  },
});
