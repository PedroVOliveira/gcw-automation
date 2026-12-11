import { app, Menu, Tray, type BrowserWindow } from "electron";
import type { SessionState } from "../ui/server.js";
import { resolveTrayIconPath } from "./app-icon.js";
import type { BackgroundModeShell } from "./background-mode.js";
import { createDock } from "./dock.js";
import type { RelaunchGuard } from "./relaunch-guard.js";
import { createSessionTray } from "./session-tray.js";
import type { TrayMenuActions } from "./tray-menu.js";
import { hasTrayHost } from "./tray-support.js";

export interface BackgroundShellOptions extends TrayMenuActions {
  readonly panel: BrowserWindow;
  readonly platform: NodeJS.Platform;
  readonly relaunchGuard: Pick<RelaunchGuard, "hold" | "release">;
}

export interface BackgroundShell extends BackgroundModeShell {
  update(state: SessionState): void;
  destroy(): void;
}

export function createBackgroundShell(
  options: BackgroundShellOptions,
): BackgroundShell {
  const { panel, platform, relaunchGuard } = options;
  const dock = createDock(app);
  const tray = createSessionTray<Menu>({
    platform,
    createIcon: () => new Tray(resolveTrayIconPath(platform)),
    buildMenu: (items) => Menu.buildFromTemplate(items),
    send: options.send,
    openPanel: options.openPanel,
  });
  let isTrayShown = false;

  return {
    hasTray: () => hasTrayHost(platform),
    showTray(): void {
      tray.show();
      relaunchGuard.hold();
      isTrayShown = true;
    },
    removeTray(): void {
      isTrayShown = false;
      relaunchGuard.release();
      tray.remove();
    },
    hidePanel(): void {
      const hide = (): void => {
        // The mode may have been left while full screen was closing.
        if (!isTrayShown || panel.isDestroyed()) {
          return;
        }
        panel.hide();
        dock.hide();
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
      dock.show();
      if (panel.isMinimized()) {
        panel.restore();
      }
      panel.show();
      panel.focus();
    },
    minimizePanel(): void {
      panel.minimize();
    },
    update: (state) => tray.update(state),
    destroy: () => tray.remove(),
  };
}
