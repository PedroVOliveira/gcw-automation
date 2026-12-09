import { contextBridge, ipcRenderer } from "electron";

interface StageRectPayload {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const IPC_CHANNELS = {
  setStageBounds: "gcw:stage-bounds",
  setGameVisible: "gcw:game-visible",
  reloadGame: "gcw:reload-game",
  openGameDevTools: "gcw:open-game-devtools",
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
});
