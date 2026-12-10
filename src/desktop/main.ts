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

function createWebContentsViewAdapter(view: WebContentsView): GameViewAdapter {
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
  };
}

function registerDesktopIpc(window: BrowserWindow): () => void {
  const isFromMainWindow = (event: IpcMainEvent): boolean =>
    !window.isDestroyed() && event.sender === window.webContents;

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

  ipcMain.on(IPC_CHANNELS.setStageBounds, onSetStageBounds);
  ipcMain.on(IPC_CHANNELS.setGameVisible, onSetGameVisible);
  ipcMain.on(IPC_CHANNELS.reloadGame, onReloadGame);
  ipcMain.on(IPC_CHANNELS.openGameDevTools, onOpenGameDevTools);

  return () => {
    ipcMain.removeListener(IPC_CHANNELS.setStageBounds, onSetStageBounds);
    ipcMain.removeListener(IPC_CHANNELS.setGameVisible, onSetGameVisible);
    ipcMain.removeListener(IPC_CHANNELS.reloadGame, onReloadGame);
    ipcMain.removeListener(IPC_CHANNELS.openGameDevTools, onOpenGameDevTools);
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

  const [{ startUiServer }, { GAME_LOBBY_URL }] = await Promise.all([
    import("../ui/server.js"),
    import("../core/constants.js"),
  ]);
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
      partition: GAME_SESSION_PARTITION,
      preload: GAME_PRELOAD_PATH,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  gameView.setVisible(false);
  mainWindow.contentView.addChildView(gameView);

  gameViewController = new GameViewController(
    createWebContentsViewAdapter(gameView),
    { isDevMode: !app.isPackaged },
  );

  const reapplyZoom = (): void => {
    gameViewController?.reapplyZoom();
  };
  gameView.webContents.on("did-finish-load", reapplyZoom);
  gameView.webContents.on("did-navigate", reapplyZoom);

  const unregisterIpc = registerDesktopIpc(mainWindow);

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
