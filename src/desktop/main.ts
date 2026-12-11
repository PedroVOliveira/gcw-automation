import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionSnapshot } from "../core/session-snapshot.js";
import {
  app,
  BrowserWindow,
  ipcMain,
  Notification,
  WebContentsView,
  type IpcMainEvent,
  type WebContents,
} from "electron";
import { applyAppIcon } from "./app-icon.js";
import { BackgroundModeController } from "./background-mode.js";
import { createBackgroundWindows } from "./background-windows.js";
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
import { buildSessionNotification } from "./session-notification.js";
import type { StageRect } from "./stage-layout.js";
import {
  APP_WINDOW_BACKGROUND_COLOR,
  APP_WINDOW_TITLE,
} from "./window-style.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(CURRENT_DIR, "preload.cjs");
const GAME_PRELOAD_PATH = path.join(CURRENT_DIR, "game-preload.cjs");
const GAME_SESSION_PARTITION = "persist:gcw-game";
const DEVTOOLS_WINDOW_SIZE = { width: 1000, height: 700 } as const;
const DEVTOOLS_CLOSE_TIMEOUT_MS = 2_000;
// Matches appId in electron-builder.yml.
const APP_USER_MODEL_ID = "com.gcw.automation";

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
  enterBackgroundMode: "gcw:enter-background-mode",
  exitBackgroundMode: "gcw:exit-background-mode",
} as const;

let uiServerClose: (() => Promise<void>) | null = null;
let mainWindow: BrowserWindow | null = null;
let gameView: WebContentsView | null = null;
let gameViewController: GameViewController | null = null;
let backgroundMode: BackgroundModeController | null = null;
// Held so the click handler survives garbage collection.
let sessionNotification: Notification | null = null;

function notifySessionEnd(snapshot: SessionSnapshot): void {
  const content = buildSessionNotification(snapshot);
  if (!content || !Notification.isSupported()) {
    return;
  }
  sessionNotification = new Notification(content);
  sessionNotification.on("click", () => {
    backgroundMode?.focusCurrentWindow();
  });
  sessionNotification.on("failed", (_event, error) => {
    console.warn(`Nao foi possivel exibir a notificacao: ${error}`);
  });
  sessionNotification.show();
}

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

// DevTools gets its own window so it opens on the app's display, in front.
function createGameDevToolsWindow(view: WebContentsView): {
  open(): void;
  close(): Promise<boolean>;
} {
  let toolsWindow: BrowserWindow | null = null;

  return {
    open(): void {
      if (view.webContents.isDestroyed()) {
        return;
      }
      if (toolsWindow) {
        toolsWindow.show();
        toolsWindow.focus();
        return;
      }
      const owner = mainWindow?.getBounds();
      toolsWindow = new BrowserWindow({
        ...DEVTOOLS_WINDOW_SIZE,
        ...(owner
          ? {
              x: Math.round(
                owner.x + (owner.width - DEVTOOLS_WINDOW_SIZE.width) / 2,
              ),
              y: Math.round(
                owner.y + (owner.height - DEVTOOLS_WINDOW_SIZE.height) / 2,
              ),
            }
          : {}),
        title: "DevTools do Jogo",
      });
      toolsWindow.on("closed", () => {
        toolsWindow = null;
        if (!view.webContents.isDestroyed()) {
          view.webContents.closeDevTools();
        }
      });
      view.webContents.setDevToolsWebContents(toolsWindow.webContents);
      view.webContents.openDevTools({ mode: "detach" });
    },
    async close(): Promise<boolean> {
      const current = toolsWindow;
      if (!current) {
        return false;
      }
      const closed = new Promise<void>((resolve) => {
        current.once("closed", () => resolve());
        setTimeout(resolve, DEVTOOLS_CLOSE_TIMEOUT_MS);
      });
      current.destroy();
      await closed;
      return true;
    },
  };
}

function createWebContentsViewAdapter(
  view: WebContentsView,
  buildSetAudioScript: (volume: number, muted: boolean) => string,
): GameViewAdapter {
  const devTools = createGameDevToolsWindow(view);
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
      devTools.open();
    },
    closeDevTools(): Promise<boolean> {
      return devTools.close();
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
  isFromMiniWindow: (sender: WebContents) => boolean,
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

  const onEnterBackgroundMode = (event: IpcMainEvent): void => {
    if (!isFromMainWindow(event)) {
      return;
    }
    backgroundMode?.enter();
  };

  const onExitBackgroundMode = (event: IpcMainEvent): void => {
    if (!isFromMainWindow(event) && !isFromMiniWindow(event.sender)) {
      return;
    }
    backgroundMode?.exit();
  };

  ipcMain.on(IPC_CHANNELS.enterBackgroundMode, onEnterBackgroundMode);
  ipcMain.on(IPC_CHANNELS.exitBackgroundMode, onExitBackgroundMode);
  ipcMain.on(IPC_CHANNELS.setStageBounds, onSetStageBounds);
  ipcMain.on(IPC_CHANNELS.setGameVisible, onSetGameVisible);
  ipcMain.on(IPC_CHANNELS.reloadGame, onReloadGame);
  ipcMain.on(IPC_CHANNELS.openGameDevTools, onOpenGameDevTools);
  ipcMain.on(IPC_CHANNELS.setGameAudio, onSetGameAudio);
  ipcMain.on(IPC_CHANNELS.getGameAudioInit, onGetGameAudioInit);

  return () => {
    ipcMain.removeListener(
      IPC_CHANNELS.enterBackgroundMode,
      onEnterBackgroundMode,
    );
    ipcMain.removeListener(
      IPC_CHANNELS.exitBackgroundMode,
      onExitBackgroundMode,
    );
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
    { GAME_LOBBY_URL, MINI_PAGE_PATH },
    { loadUserSettings },
    { buildGameAudioInitScript, buildSetGameAudioScript },
  ] = await Promise.all([
    import("../ui/server.js"),
    import("../core/constants.js"),
    import("../core/user-settings.js"),
    import("../core/game-audio.js"),
  ]);
  const initialSettings = await loadUserSettings(userDataDir);
  const server = await startUiServer(0, {
    onSessionEnd: notifySessionEnd,
    // An open DevTools target can stall Playwright's CDP connection.
    beforeBrowserConnect: async () => {
      if (await gameViewController?.closeDevTools()) {
        console.log("DevTools do Jogo fechado para conectar a automacao.");
      }
      mainWindow?.webContents.closeDevTools();
    },
  });
  uiServerClose = server.close;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    title: APP_WINDOW_TITLE,
    backgroundColor: APP_WINDOW_BACKGROUND_COLOR,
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
      // The game must keep its frame rate while minimized or hidden.
      backgroundThrottling: false,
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

  const backgroundWindows = createBackgroundWindows({
    panel: mainWindow,
    miniUrl: `${server.url}${MINI_PAGE_PATH}`,
    preloadPath: PRELOAD_PATH,
    onMiniClosed: () => backgroundMode?.exit(),
  });
  const unregisterIpc = registerDesktopIpc(
    mainWindow,
    buildGameAudioInitScript,
    backgroundWindows.isFromMiniWindow,
  );
  backgroundMode = new BackgroundModeController(
    backgroundWindows,
    gameViewController,
  );

  void gameView.webContents.loadURL(GAME_LOBBY_URL).catch(() => {
    // Ignore navigation aborts if the window closes while loading.
  });

  await mainWindow.loadURL(server.url);

  mainWindow.on("closed", () => {
    unregisterIpc();
    backgroundWindows.destroy();
    backgroundMode = null;
    gameViewController = null;
    gameView = null;
    mainWindow = null;
  });
}

ipcMain.on(GAME_WS_BRIDGE_CHANNEL, (event) => {
  event.returnValue = GAME_WS_BRIDGE_SCRIPT;
});

app.whenReady().then(() => {
  applyAppIcon(app, process.platform);
  // Windows drops notifications from apps without an AppUserModelID.
  if (process.platform === "win32") {
    app.setAppUserModelId(APP_USER_MODEL_ID);
  }
  void createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
      return;
    }
    backgroundMode?.exit();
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
