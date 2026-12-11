import type { SessionState } from "../ui/server.js";
import {
  buildTrayMenu,
  type SessionCommand,
  type TrayMenuActions,
  type TrayMenuItem,
} from "./tray-menu.js";
import { APP_WINDOW_TITLE } from "./window-style.js";

/** The subset of Electron's Tray the session tray uses. */
export interface TrayIcon<Menu> {
  setToolTip(toolTip: string): void;
  setContextMenu(menu: Menu): void;
  popUpContextMenu(): void;
  on(event: "click", listener: () => void): unknown;
  destroy(): void;
}

export interface SessionTrayOptions<Menu> extends TrayMenuActions {
  readonly platform: NodeJS.Platform;
  readonly createIcon: () => TrayIcon<Menu>;
  readonly buildMenu: (items: TrayMenuItem[]) => Menu;
}

export interface SessionTray {
  show(): void;
  remove(): void;
  update(state: SessionState): void;
}

export function createSessionCommandSender(
  serverUrl: string,
): (command: SessionCommand) => void {
  return (command) => {
    void fetch(`${serverUrl}/api/${command}`, { method: "POST" }).catch(
      (error: unknown) => {
        console.warn(`Nao foi possivel enviar o comando ${command}: ${error}`);
      },
    );
  };
}

export function createSessionTray<Menu>(
  options: SessionTrayOptions<Menu>,
): SessionTray {
  let icon: TrayIcon<Menu> | null = null;
  let state: SessionState = { mode: "idle", session: null };
  let renderedMenu = "";

  const render = (): void => {
    if (!icon) {
      return;
    }
    const items = buildTrayMenu(state, options);
    // Replacing an unchanged menu would still close or flicker it.
    const signature = JSON.stringify(items);
    if (signature === renderedMenu) {
      return;
    }
    renderedMenu = signature;
    icon.setContextMenu(options.buildMenu(items));
  };

  return {
    show(): void {
      if (icon) {
        return;
      }
      const created = options.createIcon();
      created.setToolTip(APP_WINDOW_TITLE);
      // Windows opens a tray's context menu on right click only.
      if (options.platform === "win32") {
        created.on("click", () => created.popUpContextMenu());
      }
      icon = created;
      renderedMenu = "";
      render();
    },
    remove(): void {
      const removed = icon;
      if (!removed) {
        return;
      }
      icon = null;
      // "Abrir painel" removes the icon from inside its own native menu.
      setImmediate(() => removed.destroy());
    },
    update(next: SessionState): void {
      state = next;
      render();
    },
  };
}
