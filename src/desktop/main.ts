import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  ipcMain,
  WebContentsView,
  type IpcMainEvent,
} from "electron";
import {
  resolveCdpEndpoint,
  resolveCdpPortSwitch,
} from "./cdp-config.js";
import {
  GameViewController,
  type GameViewAdapter,
} from "./game-view-controller.js";
import {
  GAME_WS_BRIDGE_CHANNEL,
  GAME_WS_BRIDGE_SCRIPT,
} from "./game-ws-bridge.js";
import type { StageRect } from "./stage-layout.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(CURRENT_DIR, "preload.cjs");
const GAME_PRELOAD_PATH = path.join(CURRENT_DIR, "game-preload.cjs");
const GAME_SESSION_PARTITION = "persist:gcw-game";

const REQUESTED_CDP_PORT = resolveCdpPortSwitch(process.env.GCW_CDP_PORT);
app.commandLine.appendSwitch(
  "remote-debugging-port",
  String(REQUESTED_CDP_PORT),
);
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
if (REQUESTED_CDP_PORT > 0) {
  process.env.GCW_CDP_ENDPOINT = `http://127.0.0.1:${REQUESTED_CDP_PORT}`;
}

const IPC_CHANNELS = {
  setStageBounds: "gcw:stage-bounds",
  setGameVisible: "gcw:game-visible",
  reloadGame: "gcw:reload-game",
  openGameDevTools: "gcw:open-game-devtools",
  setGameAudio: "gcw:game-audio",
  getGameAudioInit: "gcw:game-audio-init",
} as const;

let uiServerClose: (() => Promise<void>) | null = null;
let mainWindow: BrowserWindow | null = null;
let gameView: WebContentsView | null = null;
let gameViewController: GameViewController | null = null;

function isValidStageRect(value: unknown): value is StageRect {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.x === "number" &&
    typeof candidate.y === "number" &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number"
  );
}

function createWebContentsViewAdapter(
  view: WebContentsView,
  buildSetAudioScript: (volume: number, muted: boolean) => string,
): GameViewAdapter {
  return {
    setBounds(rect: StageRect): void {
      view.setBounds({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.max(0, Math.round(rect.width)),
        height: Math.max(0, Math.round(rect.height)),
      });
    },
    setZoomFactor(factor: number): void {
      if (!view.webContents.isDestroyed()) {
        view.webContents.setZoomFactor(factor);
      }
    },
    setVisible(visible: boolean): void {
      view.setVisible(visible);
    },
    reload(): void {
      if (!view.webContents.isDestroyed()) {
        view.webContents.reload();
      }
    },
    openDevTools(): void {
      if (!view.webContents.isDestroyed()) {
        view.webContents.openDevTools({ mode: "detach" });
      }
    },
    setAudioMuted(muted: boolean): void {
      if (!view.webContents.isDestroyed()) {
        view.webContents.setAudioMuted(muted);
      }
    },
    setAudioVolume(volume: number, muted: boolean): void {
      if (view.webContents.isDestroyed()) {
        return;
      }
      const script = buildSetAudioScript(volume, muted);
      try {
        for (const frame of view.webContents.mainFrame.framesInSubtree) {
          void frame.executeJavaScript(script).catch(() => {
            // Ignore frames that are navigating or destroyed.
          });
        }
      } catch {
        void view.webContents.executeJavaScript(script).catch(() => {
          // Ignore navigation races.
        });
      }
    },
  };
}

function registerDesktopIpc(
  window: BrowserWindow,
  buildInitAudioScript: (volume: number, muted: boolean) => string,
): () => void {
  const isFromMainWindow = (event: IpcMainEvent): boolean =>
    !window.isDestroyed() && event.sender === window.webContents;

  const isFromGameView = (event: IpcMainEvent): boolean =>
    gameView !== null &&
    !gameView.webContents.isDestroyed() &&
    event.sender === gameView.webContents;

  const onSetStageBounds = (event: IpcMainEvent, payload: unknown): void => {
    if (!isFromMainWindow(event) || !isValidStageRect(payload)) {
      return;
    }
    gameViewController?.setStageBounds(payload);
  };

  const onSetGameVisible = (event: IpcMainEvent, payload: unknown): void => {
    if (!isFromMainWindow(event)) {
      return;
    }
    gameViewController?.setVisible(Boolean(payload));
  };

  const onReloadGame = (event: IpcMainEvent): void => {
    if (!isFromMainWindow(event)) {
      return;
    }
    gameViewController?.reload();
  };

  const onOpenGameDevTools = (event: IpcMainEvent): void => {
    if (!isFromMainWindow(event)) {
      return;
    }
    gameViewController?.openDevTools();
  };

  const onSetGameAudio = (event: IpcMainEvent, payload: unknown): void => {
    if (!isFromMainWindow(event) || !payload || typeof payload !== "object") {
      return;
    }
    const candidate = payload as Record<string, unknown>;
    const patch: { volume?: number; muted?: boolean } = {};
    if (typeof candidate.volume === "number" && Number.isFinite(candidate.volume)) {
      patch.volume = candidate.volume;
    }
    if (typeof candidate.muted === "boolean") {
      patch.muted = candidate.muted;
    }
    gameViewController?.setAudio(patch);
  };

  const onGetGameAudioInit = (event: IpcMainEvent): void => {
    if (!isFromGameView(event)) {
      event.returnValue = "";
      return;
    }
    const state = gameViewController?.getAudioState() ?? {
      volume: 100,
      muted: false,
    };
    event.returnValue = buildInitAudioScript(state.volume, state.muted);
  };

  ipcMain.on(IPC_CHANNELS.setStageBounds, onSetStageBounds);
  ipcMain.on(IPC_CHANNELS.setGameVisible, onSetGameVisible);
  ipcMain.on(IPC_CHANNELS.reloadGame, onReloadGame);
  ipcMain.on(IPC_CHANNELS.openGameDevTools, onOpenGameDevTools);
  ipcMain.on(IPC_CHANNELS.setGameAudio, onSetGameAudio);
  ipcMain.on(IPC_CHANNELS.getGameAudioInit, onGetGameAudioInit);

  return () => {
    ipcMain.removeListener(IPC_CHANNELS.setStageBounds, onSetStageBounds);
    ipcMain.removeListener(IPC_CHANNELS.setGameVisible, onSetGameVisible);
    ipcMain.removeListener(IPC_CHANNELS.reloadGame, onReloadGame);
    ipcMain.removeListener(IPC_CHANNELS.openGameDevTools, onOpenGameDevTools);
    ipcMain.removeListener(IPC_CHANNELS.setGameAudio, onSetGameAudio);
    ipcMain.removeListener(IPC_CHANNELS.getGameAudioInit, onGetGameAudioInit);
  };
}

async function createMainWindow(): Promise<void> {
  const userDataDir = app.getPath("userData");
  process.env.GCW_DATA_DIR = userDataDir;
  process.env.GCW_PACKAGED = app.isPackaged ? "1" : "0";
  process.env.GCW_CDP_ENDPOINT = await resolveCdpEndpoint({
    explicitPort: REQUESTED_CDP_PORT,
    userDataDir,
  });

  const [
    { startUiServer },
    { GAME_LOBBY_URL },
    { loadUserSettings },
    { buildGameAudioInitScript, buildSetGameAudioScript },
  ] = await Promise.all([
    import("../ui/server.js"),
    import("../core/constants.js"),
    import("../core/user-settings.js"),
    import("../core/game-audio.js"),
  ]);
  const initialSettings = await loadUserSettings(userDataDir);
  const server = await startUiServer(0);
  uiServerClose = server.close;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    title: "GCW Automation",
    backgroundColor: "#0b1921",
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  mainWindow.maximize();

  gameView = new WebContentsView({
    webPreferences: {
      preload: GAME_PRELOAD_PATH,
      partition: GAME_SESSION_PARTITION,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  gameView.setVisible(false);
  mainWindow.contentView.addChildView(gameView);

  gameViewController = new GameViewController(
    createWebContentsViewAdapter(gameView, buildSetGameAudioScript),
    { isDevMode: !app.isPackaged },
  );
  gameViewController.setAudio({
    volume: initialSettings.audioVolume,
    muted: initialSettings.audioMuted,
  });

  const reapplyStageState = (): void => {
    gameViewController?.reapplyZoom();
    gameViewController?.reapplyAudio();
  };
  const reapplyAudioOnly = (): void => {
    gameViewController?.reapplyAudio();
  };
  gameView.webContents.on("did-finish-load", reapplyStageState);
  gameView.webContents.on("did-navigate", reapplyStageState);
  gameView.webContents.on("did-frame-finish-load", reapplyAudioOnly);

  const unregisterIpc = registerDesktopIpc(mainWindow, buildGameAudioInitScript);

  void gameView.webContents.loadURL(GAME_LOBBY_URL).catch(() => {
    // Ignore navigation aborts if the window closes while loading.
  });

  await mainWindow.loadURL(server.url);

  mainWindow.on("closed", () => {
    unregisterIpc();
    gameViewController = null;
    gameView = null;
    mainWindow = null;
  });
}

ipcMain.on(GAME_WS_BRIDGE_CHANNEL, (event) => {
  event.returnValue = GAME_WS_BRIDGE_SCRIPT;
});

app.whenReady().then(() => {
  void createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", () => {
  if (uiServerClose) {
    const closeFn = uiServerClose;
    uiServerClose = null;
    void closeFn();
  }
});
