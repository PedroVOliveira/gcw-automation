import path from "node:path";
import { fileURLToPath } from "node:url";

// The build script copies build/icon.png next to the compiled module.
export const APP_ICON_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "icon.png",
);

interface IconWindow {
  setIcon(iconPath: string): void;
}

interface IconApp {
  readonly isPackaged: boolean;
  readonly dock?: { setIcon(iconPath: string): void } | undefined;
  on(
    event: "browser-window-created",
    listener: (event: unknown, window: IconWindow) => void,
  ): unknown;
}

export function applyAppIcon(app: IconApp, platform: NodeJS.Platform): void {
  // BrowserWindow.setIcon only exists on Windows and Linux.
  if (platform !== "darwin") {
    app.on("browser-window-created", (_event, window) => {
      window.setIcon(APP_ICON_PATH);
    });
    return;
  }
  if (!app.isPackaged) {
    app.dock?.setIcon(APP_ICON_PATH);
  }
}
