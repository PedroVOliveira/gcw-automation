import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import {
  DifficultyPreset,
  RunOutcome,
  WorkflowName,
} from "../src/core/constants.js";
import { startUiServer, type RunningUiServer } from "../src/ui/server.js";
import { createFakeSessions } from "./support/fake-session.js";

const VICTORY = { outcome: RunOutcome.Victory, durationMs: 10 };

interface BridgeWindow {
  bridgeCalls: string[];
}

// A string, because tsx decorates functions with helpers the page lacks.
const FAKE_DESKTOP_BRIDGE = `
  window.bridgeCalls = [];
  window.gcwDesktop = {
    isElectron: true,
    setStageBounds() {},
    setGameVisible() {},
    reloadGame() {},
    openGameDevTools() {},
    setGameAudio() {},
    enterBackgroundMode() { window.bridgeCalls.push("enter"); },
  };
`;

let browser: Browser;
let dataDir = "";

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-button-"));
  await fs.writeFile(
    path.join(dataDir, "user-settings.json"),
    JSON.stringify({ tutorialSeen: true }),
  );
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser.close();
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function startServer() {
  const sessions = createFakeSessions();
  const server = await startUiServer(0, {
    dataDir,
    isPackaged: true,
    createSession: sessions.createSession,
  });
  return { sessions, server };
}

async function openDesktopPage(url: string): Promise<Page> {
  const page = await browser.newPage();
  await page.addInitScript(FAKE_DESKTOP_BRIDGE);
  await page.goto(url);
  return page;
}

function bridgeCalls(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as BridgeWindow).bridgeCalls,
  );
}

async function start(server: RunningUiServer): Promise<void> {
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
}

async function waitForText(
  page: Page,
  selector: string,
  expected: string,
): Promise<void> {
  await page
    .locator(selector)
    .filter({ hasText: expected })
    .waitFor({ timeout: 3000 });
}

describe("Modo Segundo Plano button in the panel", () => {
  it("is not offered in a plain browser", async () => {
    const { server } = await startServer();
    const page = await browser.newPage();
    try {
      await page.goto(server.url);
      assert.equal(await page.locator("#backgroundModeBtn").isHidden(), true);
    } finally {
      await page.close();
      await server.close();
    }
  });

  it("is available only while the automation is running or paused", async () => {
    const { server, sessions } = await startServer();
    const page = await openDesktopPage(server.url);
    const button = page.locator("#backgroundModeBtn");
    try {
      await waitForText(page, "#statusText", "Ocioso");
      assert.equal(await button.isDisabled(), true);

      await start(server);
      const run = await sessions.nextRun();
      await waitForText(page, "#statusText", "Executando");
      await button.click();
      assert.deepEqual(await bridgeCalls(page), ["enter"]);

      await fetch(`${server.url}/api/pause`, { method: "POST" });
      run.finish(VICTORY);
      await waitForText(page, "#statusText", "Pausado");
      assert.equal(await button.isEnabled(), true);

      await fetch(`${server.url}/api/stop`, { method: "POST" });
      await waitForText(page, "#statusText", "Ocioso");
      assert.equal(await button.isDisabled(), true);
    } finally {
      await page.close();
      await server.close();
    }
  });
});
