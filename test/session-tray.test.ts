import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DifficultyPreset,
  RunOutcome,
  WorkflowName,
} from "../src/core/constants.js";
import {
  createSessionCommandSender,
  createSessionTray,
} from "../src/desktop/session-tray.js";
import type { TrayMenuItem } from "../src/desktop/tray-menu.js";
import { startUiServer, type SessionState } from "../src/ui/server.js";
import { createFakeSessions } from "./support/fake-session.js";

const VICTORY = { outcome: RunOutcome.Victory, durationMs: 10 };
const WAIT_TIMEOUT_MS = 3_000;
const WAIT_STEP_MS = 10;

let dataDir = "";

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-tray-"));
});

after(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function waitFor(condition: () => boolean, what: () => string) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (!condition()) {
    assert.ok(Date.now() < deadline, what());
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
}

function createFakeTrayIcons() {
  const icons: Array<ReturnType<typeof createIcon>> = [];
  function createIcon() {
    let clickListener: (() => void) | undefined;
    const icon = {
      menu: [] as readonly TrayMenuItem[],
      destroyed: false,
      popUps: 0,
      setToolTip(): void {},
      setContextMenu(menu: readonly TrayMenuItem[]): void {
        icon.menu = menu;
      },
      popUpContextMenu(): void {
        icon.popUps += 1;
      },
      on(_event: "click", listener: () => void): void {
        clickListener = listener;
      },
      leftClick(): void {
        clickListener?.();
      },
      destroy(): void {
        icon.destroyed = true;
      },
    };
    return icon;
  }
  return {
    icons,
    createIcon: () => {
      const icon = createIcon();
      icons.push(icon);
      return icon;
    },
  };
}

async function startApp(platform: NodeJS.Platform = "darwin") {
  const sessions = createFakeSessions();
  const fake = createFakeTrayIcons();
  const opened: string[] = [];
  let serverUrl = "";
  const tray = createSessionTray<readonly TrayMenuItem[]>({
    platform,
    createIcon: fake.createIcon,
    buildMenu: (items) => items,
    send: (command) => createSessionCommandSender(serverUrl)(command),
    openPanel: () => opened.push("panel"),
  });
  const states: SessionState[] = [];
  const server = await startUiServer(0, {
    dataDir,
    isPackaged: true,
    createSession: sessions.createSession,
    onSessionChange: (state) => {
      states.push(state);
      tray.update(state);
    },
  });
  serverUrl = server.url;

  const icon = () => {
    const current = fake.icons.at(-1);
    assert.ok(current, "no tray icon was created");
    return current;
  };
  const labels = (): string[] =>
    icon()
      .menu.filter((item) => item.type !== "separator")
      .map((item) => item.label ?? "");

  return {
    sessions,
    server,
    tray,
    icons: fake.icons,
    icon,
    opened,
    labels,
    async waitForLabel(label: string): Promise<void> {
      await waitFor(
        () => labels().includes(label),
        () => `"${label}" not in the menu: ${labels().join(" | ")}`,
      );
    },
    click(label: string): void {
      const item = icon().menu.find((candidate) => candidate.label === label);
      assert.ok(item?.click, `"${label}" cannot be clicked`);
      assert.notEqual(item.enabled, false, `"${label}" is disabled`);
      item.click();
    },
    async start(): Promise<void> {
      await fetch(`${server.url}/api/start`, {
        method: "POST",
        body: JSON.stringify({
          workflow: WorkflowName.Berkas,
          characterId: "lass",
          maxRuns: 2,
          infinite: false,
          retries: 0,
          stopOnFailure: false,
          difficulty: DifficultyPreset.Heroic,
        }),
      });
    },
  };
}

describe("Tray menu of the Modo Segundo Plano", () => {
  it("shows the session that was already running when the icon appeared", async () => {
    const app = await startApp();
    try {
      await app.start();
      await app.sessions.nextRun();
      assert.equal(app.icons.length, 0);

      app.tray.show();

      await app.waitForLabel("Executando · Run 1 de 2");
      assert.deepEqual(app.labels(), [
        "Lass · Covil de Berkas",
        "Executando · Run 1 de 2",
        "Vitórias 0 · Derrotas 0 · Falhas 0",
        "Pausar",
        "Parar",
        "Abrir painel",
      ]);
    } finally {
      await app.server.close();
    }
  });

  it("pauses, resumes and stops the automation, following its state", async () => {
    const app = await startApp();
    try {
      await app.start();
      const first = await app.sessions.nextRun();
      app.tray.show();

      app.click("Pausar");
      await app.waitForLabel("Pausando após esta run... · Run 1 de 2");
      first.finish(VICTORY);
      await app.waitForLabel("Pausado · Run 1 de 2");
      await app.waitForLabel("Vitórias 1 · Derrotas 0 · Falhas 0");

      app.click("Retomar");
      await app.sessions.nextRun();
      await app.waitForLabel("Executando · Run 2 de 2");

      app.click("Parar");
      await app.waitForLabel("Forçar parada agora");
      app.click("Forçar parada agora");
      await app.waitForLabel("Parada pelo usuário · Run 2 de 2");
    } finally {
      await app.server.close();
    }
  });

  it("keeps the result in the menu until the panel is opened", async () => {
    const app = await startApp();
    try {
      await app.start();
      app.tray.show();
      (await app.sessions.nextRun()).finish(VICTORY);
      (await app.sessions.nextRun()).finish(VICTORY);

      await app.waitForLabel("Meta de runs concluída · Run 2 de 2");
      assert.deepEqual(app.labels(), [
        "Lass · Covil de Berkas",
        "Meta de runs concluída · Run 2 de 2",
        "Vitórias 2 · Derrotas 0 · Falhas 0",
        "Abrir painel",
      ]);

      app.click("Abrir painel");
      assert.deepEqual(app.opened, ["panel"]);
    } finally {
      await app.server.close();
    }
  });

  it("only exists between show and remove", async () => {
    const app = await startApp();
    try {
      await app.start();
      await app.sessions.nextRun();
      app.tray.show();
      app.tray.show();
      assert.equal(app.icons.length, 1);

      app.tray.remove();
      // Destroying it inside its own menu click would tear that menu down.
      assert.equal(app.icon().destroyed, false);
      await waitFor(
        () => app.icon().destroyed,
        () => "the icon was never destroyed",
      );

      await fetch(`${app.server.url}/api/pause`, { method: "POST" });
      assert.equal(app.icons.length, 1);
      app.tray.show();
      await app.waitForLabel("Pausando após esta run... · Run 1 de 2");
    } finally {
      await app.server.close();
    }
  });

  it("opens the menu on a left click only where the system does not", async () => {
    for (const [platform, popUps] of [
      ["win32", 1],
      ["darwin", 0],
      ["linux", 0],
    ] as const) {
      const app = await startApp(platform);
      try {
        app.tray.show();
        app.icon().leftClick();
        assert.equal(app.icon().popUps, popUps, platform);
      } finally {
        await app.server.close();
      }
    }
  });
});
