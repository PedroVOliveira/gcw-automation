import { app, BrowserWindow, screen } from "electron";
import type { BackgroundModeWindows } from "./background-mode.js";

const MINI_WINDOW_SIZE = { width: 320, height: 290 } as const;
const MINI_WINDOW_MARGIN = 24;

export interface BackgroundWindowsOptions {
  readonly panel: BrowserWindow;
  readonly miniUrl: string;
  readonly preloadPath: string;
  /** The user closed the Mini Janela, or it failed to load. */
  readonly onMiniClosed: () => void;
}

export function createBackgroundWindows(
  options: BackgroundWindowsOptions,
): BackgroundModeWindows & { destroy(): void } {
  const { panel } = options;
  let mini: BrowserWindow | null = null;

  const openMiniWindow = (): void => {
    const { workArea } = screen.getDisplayMatching(panel.getBounds());
    const window = new BrowserWindow({
      ...MINI_WINDOW_SIZE,
      x:
        workArea.x +
        workArea.width -
        MINI_WINDOW_SIZE.width -
        MINI_WINDOW_MARGIN,
      y: workArea.y + MINI_WINDOW_MARGIN,
      useContentSize: true,
      title: "GCW Automation",
      backgroundColor: "#0b1921",
      alwaysOnTop: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        preload: options.preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    window.removeMenu();
    window.on("closed", () => {
      mini = null;
      options.onMiniClosed();
    });
    void window.loadURL(options.miniUrl).catch(() => {
      if (!window.isDestroyed()) {
        window.destroy();
      }
    });
    mini = window;
  };

  return {
    openMiniWindow,
    closeMiniWindow(): void {
      mini?.destroy();
    },
    focusMiniWindow(): void {
      mini?.show();
      mini?.focus();
    },
    hidePanel(): void {
      const hide = (): void => {
        // The mode may have been left while full screen was closing.
        if (!mini || panel.isDestroyed()) {
          return;
        }
        panel.hide();
        app.dock?.hide();
      };
      // macOS leaves an empty black Space behind a hidden full screen window.
      if (panel.isFullScreen()) {
        panel.once("leave-full-screen", hide);
        panel.setFullScreen(false);
        return;
      }
      hide();
    },
    showPanel(): void {
      if (panel.isDestroyed()) {
        return;
      }
      void app.dock?.show();
      if (panel.isMinimized()) {
        panel.restore();
      }
      panel.show();
      panel.focus();
    },
    destroy(): void {
      mini?.removeAllListeners("closed");
      mini?.destroy();
      mini = null;
    },
  };
}
