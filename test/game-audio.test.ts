import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { StateSensor } from "../src/core/state-sensor.js";
import {
  updateUserSettings,
} from "../src/core/user-settings.js";
import { createUiApp, type UiApp } from "../src/ui/server.js";

async function createDataDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "gcw-audio-"));
}

async function serve(app: UiApp): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    void app.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe("game audio controls in the dashboard", () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
  });

  it("shows the controls, drives the desktop bridge and keeps them after reload", async () => {
    const dataDir = await createDataDir();
    await updateUserSettings({ tutorialSeen: true }, dataDir);
    const app = createUiApp({ dataDir, isPackaged: true });
    const server = await serve(app);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.addInitScript(`
      window.__audioCalls = [];
      window.gcwDesktop = {
        isElectron: true,
        setStageBounds() {},
        setGameVisible() {},
        reloadGame() {},
        openGameDevTools() {},
        setGameAudio(audio) { window.__audioCalls.push(audio); },
      };
    `);

    try {
      await page.goto(server.url);
      await page.locator("#gameVolumeSlider").fill("35");
      const saved = page.waitForResponse(
        (res) => res.request().method() === "PUT",
      );
      await page.locator("#muteGameBtn").click();
      await saved;

      const calls = await page.evaluate("window.__audioCalls");
      assert.deepEqual(calls, [
        { volume: 35, muted: false },
        { volume: 35, muted: true },
      ]);

      await page.reload({ waitUntil: "networkidle" });
      assert.equal(await page.locator("#gameVolumeSlider").inputValue(), "35");
      assert.equal(await page.locator("#muteGameBtn").textContent().then((t) => t?.trim()), "Desmutar");
    } finally {
      await page.close();
      server.close();
      await app.close();
    }
  });
});

describe("game audio in the local web mode", () => {
  async function runWithSession(isEmbedded: boolean): Promise<string[]> {
    const dataDir = await createDataDir();
    await updateUserSettings({ audioVolume: 25 }, dataDir);
    const scripts: string[] = [];
    let finish: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const page = {
      url: () => "about:blank",
      addInitScript: async () => {},
      evaluate: async (script: string) => {
        scripts.push(/nextVolume = \d+/.exec(script)?.[0] ?? "");
      },
    } as unknown as Page;
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: async () => {
        await finished;
        return {
          context: {} as BrowserContext,
          page,
          sensor: {
            syncExistingState: async () => {
              throw new Error("end of test session");
            },
          } as unknown as StateSensor,
          close: async () => {},
          isEmbedded,
        };
      },
    });
    const server = await serve(app);
    const send = (method: string, url: string, body: object) =>
      fetch(server.url + url, { method, body: JSON.stringify(body) });

    try {
      await send("POST", "/api/start", {
        workflow: "berkas",
        characterId: "lass",
        difficulty: "heroic",
        maxRuns: 1,
        retries: 0,
        infinite: false,
        stopOnFailure: false,
      });
      finish();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return scripts;
    } finally {
      server.close();
      await app.close();
    }
  }

  it("applies the saved volume to an external browser session only", async () => {
    assert.deepEqual(await runWithSession(false), ["nextVolume = 25"]);
    assert.deepEqual(await runWithSession(true), []);
  });
});
