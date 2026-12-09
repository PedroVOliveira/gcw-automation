import { app, BrowserWindow } from "electron";

let uiServerClose: (() => Promise<void>) | null = null;
let mainWindow: BrowserWindow | null = null;

async function createMainWindow(): Promise<void> {
  process.env.GCW_DATA_DIR = app.getPath("userData");
  process.env.GCW_PACKAGED = app.isPackaged ? "1" : "0";

  const { startUiServer } = await import("../ui/server.js");
  const server = await startUiServer(0);
  uiServerClose = server.close;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    title: "GCW Automation",
    backgroundColor: "#0d1117",
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  await mainWindow.loadURL(server.url);

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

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
