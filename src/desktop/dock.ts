import { APP_ICON_PATH } from "./app-icon.js";

// Electron silently ignores dock.hide() for 1s after dock.show() (see
// Browser::DockHide in browser_mac.mm); the extra margin covers timer jitter.
const DOCK_HIDE_BLOCKED_MS = 1_100;

interface DockApp {
  readonly isPackaged: boolean;
  readonly dock?:
    | {
        show(): Promise<void>;
        hide(): void;
        setIcon(iconPath: string): void;
      }
    | undefined;
}

export interface Dock {
  show(): void;
  hide(): void;
}

export function createDock(app: DockApp): Dock {
  let hideBlockedUntil = 0;
  let delayedHide: NodeJS.Timeout | undefined;

  return {
    show(): void {
      const { dock } = app;
      if (!dock) {
        return;
      }
      clearTimeout(delayedHide);
      hideBlockedUntil = Date.now() + DOCK_HIDE_BLOCKED_MS;
      void dock.show().then(() => {
        // An unpackaged app comes back with Electron's own icon.
        if (!app.isPackaged) {
          dock.setIcon(APP_ICON_PATH);
        }
      });
    },
    hide(): void {
      const { dock } = app;
      if (!dock) {
        return;
      }
      clearTimeout(delayedHide);
      const waitMs = hideBlockedUntil - Date.now();
      if (waitMs <= 0) {
        dock.hide();
        return;
      }
      delayedHide = setTimeout(() => dock.hide(), waitMs);
    },
  };
}
