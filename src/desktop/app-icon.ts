import path from "node:path";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

// The build script copies the build/ images next to the compiled module.
export const APP_ICON_PATH = path.join(CURRENT_DIR, "icon.png");

// Electron picks up the @2x sibling by itself, and treats a name ending in
// "Template" as a macOS template image.
export function resolveTrayIconPath(platform: NodeJS.Platform): string {
  const filename = platform === "darwin" ? "trayTemplate.png" : "tray.png";
  return path.join(CURRENT_DIR, filename);
}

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
