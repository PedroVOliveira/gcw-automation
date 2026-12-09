import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { updateUserSettings } from "../src/core/user-settings.js";
import { createUiApp, type UiApp } from "../src/ui/server.js";

interface CapturedResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

async function dispatchRequest(
  app: UiApp,
  method: string,
  urlPath: string,
  body?: string,
): Promise<CapturedResponse> {
  const req = Readable.from(
    body ? [Buffer.from(body, "utf-8")] : [],
  ) as unknown as IncomingMessage;
  req.method = method;
  req.url = urlPath;

  let status = 200;
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];

  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v;
        }
      }
      return this;
    },
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return this;
    },
  } as unknown as ServerResponse;

  await app.handleRequest(req, res);
  return { status, headers, body: Buffer.concat(chunks) };
}

async function mountAppInPage(
  page: Page,
  app: UiApp,
  sseBody = 'data: {"kind":"status","mode":"idle"}\n\n',
): Promise<void> {
  await page.route("http://gcw.local/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/events") {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: sseBody,
      });
      return;
    }
    const captured = await dispatchRequest(
      app,
      req.method(),
      url.pathname + url.search,
      req.postData() ?? undefined,
    );
    await route.fulfill({
      status: captured.status,
      contentType:
        captured.headers["content-type"] ?? "application/octet-stream",
      body: captured.body,
    });
  });
}

async function injectFakeDesktopBridge(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    const calls = {
      bounds: [] as Array<{ x: number; y: number; width: number; height: number }>,
      visible: [] as boolean[],
      reload: 0,
      devTools: 0,
    };
    w.__gcwDesktopCalls = calls;
    w.gcwDesktop = {
      isElectron: true,
      setStageBounds(rect: { x: number; y: number; width: number; height: number }) {
        calls.bounds.push(rect);
      },
      setGameVisible(visible: boolean) {
        calls.visible.push(visible);
      },
      reloadGame() {
        calls.reload += 1;
      },
      openGameDevTools() {
        calls.devTools += 1;
      },
    };
  });
}

describe("Ticket 03: Compact telemetry strip, stage controls & modal visibility", () => {
  let tempDataDir: string;
  let browser: Browser;

  before(async () => {
    tempDataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "gcw-telemetry-strip-test-"),
    );
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  it("renders Real-Time Telemetry (Status, Execução Atual, Vitórias, Derrotas, Falhas) in a compact top strip above the game stage and updates in real time", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    try {
      await mountAppInPage(
        page,
        app,
        [
          'data: {"kind":"status","mode":"running"}\n\n',
          'data: {"kind":"progress","type":"run-victory","workflow":"berkas","characterId":"lass","runIndex":3,"victories":5,"defeats":1,"failures":2}\n\n',
        ].join(""),
      );
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const strip = page.locator("#telemetryStrip");
      assert.equal(
        await strip.isVisible(),
        true,
        "Expected #telemetryStrip to be visible",
      );

      // All telemetry elements live inside #telemetryStrip
      assert.equal(await strip.locator("#statusBadge").count(), 1);
      assert.equal(await strip.locator("#statusDot").count(), 1);
      assert.equal(await strip.locator("#statusText").count(), 1);
      assert.equal(await strip.locator("#statCurrent").count(), 1);
      assert.equal(await strip.locator("#statCurrentPortrait").count(), 1);
      assert.equal(await strip.locator("#statVictories").count(), 1);
      assert.equal(await strip.locator("#statDefeats").count(), 1);
      assert.equal(await strip.locator("#statFailures").count(), 1);

      // Strip sits compactly above #gameStageSlot
      const stripBox = await strip.boundingBox();
      const stageBox = await page.locator("#gameStageSlot").boundingBox();
      assert.ok(stripBox, "Expected bounding box for #telemetryStrip");
      assert.ok(stageBox, "Expected bounding box for #gameStageSlot");
      assert.ok(
        stripBox.y + stripBox.height <= stageBox.y + 4,
        `Expected #telemetryStrip above #gameStageSlot (strip bottom=${stripBox.y + stripBox.height}, stage top=${stageBox.y})`,
      );
      assert.ok(
        stripBox.height <= 72,
        `Expected compact #telemetryStrip height (<= 72px), got ${stripBox.height}px`,
      );

      // Real-time SSE updates reflect in the compact strip
      await page.waitForFunction(
        () =>
          document.getElementById("statCurrent")?.textContent?.trim() ===
          "berkas · lass",
      );
      assert.equal(
        (await strip.locator("#statusText").textContent())?.trim(),
        "Executando",
      );
      assert.equal(
        (await strip.locator("#statVictories").textContent())?.trim(),
        "5",
      );
      assert.equal(
        (await strip.locator("#statDefeats").textContent())?.trim(),
        "1",
      );
      assert.equal(
        (await strip.locator("#statFailures").textContent())?.trim(),
        "2",
      );
      assert.equal(
        await strip.locator("#statCurrentPortrait").isVisible(),
        true,
      );
      assert.equal(
        await strip.locator("#statCurrentPortrait").getAttribute("src"),
        "/assets/characters/lass.png",
      );
    } finally {
      await page.close();
      await app.close();
    }
  });

  it("shows Recarregar jogo in packaged mode while hiding DevTools do Jogo, and shows both in devMode", async () => {
    // 1. Packaged mode (Electron)
    const packagedApp = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const packagedPage = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    try {
      await injectFakeDesktopBridge(packagedPage);
      await mountAppInPage(packagedPage, packagedApp);
      await packagedPage.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const reloadBtn = packagedPage.locator("#telemetryStrip #reloadGameBtn");
      const devToolsBtn = packagedPage.locator(
        "#telemetryStrip #openGameDevToolsBtn",
      );

      assert.equal(
        await reloadBtn.isVisible(),
        true,
        "Expected #reloadGameBtn to be visible in packaged mode",
      );
      assert.match((await reloadBtn.textContent()) ?? "", /Recarregar jogo/i);
      assert.equal(
        await devToolsBtn.isVisible(),
        false,
        "Expected #openGameDevToolsBtn to be hidden in packaged mode",
      );

      await reloadBtn.click();
      const packagedCalls = await packagedPage.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { reload: number; devTools: number };
        };
        return w.__gcwDesktopCalls;
      });
      assert.equal(packagedCalls.reload, 1);
      assert.equal(packagedCalls.devTools, 0);
    } finally {
      await packagedPage.close();
      await packagedApp.close();
    }

    // 2. Dev mode (Electron)
    const devApp = createUiApp({ dataDir: tempDataDir, isPackaged: false });
    const devPage = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    try {
      await injectFakeDesktopBridge(devPage);
      await mountAppInPage(devPage, devApp);
      await devPage.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const reloadBtn = devPage.locator("#telemetryStrip #reloadGameBtn");
      const devToolsBtn = devPage.locator(
        "#telemetryStrip #openGameDevToolsBtn",
      );

      assert.equal(
        await reloadBtn.isVisible(),
        true,
        "Expected #reloadGameBtn to be visible in devMode",
      );
      assert.equal(
        await devToolsBtn.isVisible(),
        true,
        "Expected #openGameDevToolsBtn to be visible in devMode",
      );
      assert.match((await devToolsBtn.textContent()) ?? "", /DevTools do Jogo/i);

      await reloadBtn.click();
      await devToolsBtn.click();

      const devCalls = await devPage.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { reload: number; devTools: number };
        };
        return w.__gcwDesktopCalls;
      });
      assert.equal(devCalls.reload, 1);
      assert.equal(devCalls.devTools, 1);
    } finally {
      await devPage.close();
      await devApp.close();
    }
  });

  it("hides WebContentsView when tutorial modal auto-opens or opens on demand, and restores bounds + visibility when closed", async () => {
    const firstLoadDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "gcw-modal-first-load-"),
    );
    const app = createUiApp({ dataDir: firstLoadDir, isPackaged: true });
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    try {
      await injectFakeDesktopBridge(page);
      await mountAppInPage(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      // Tutorial auto-opens on first load -> game view must be hidden
      await page.locator("#tutorialModal").waitFor({ state: "visible" });
      const afterAutoOpen = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: {
            bounds: Array<{ x: number; y: number; width: number; height: number }>;
            visible: boolean[];
          };
        };
        return {
          boundsCount: w.__gcwDesktopCalls.bounds.length,
          visibleCalls: [...w.__gcwDesktopCalls.visible],
          lastVisible: w.__gcwDesktopCalls.visible.at(-1),
        };
      });
      assert.equal(
        afterAutoOpen.visibleCalls.includes(true),
        false,
        "setGameVisible(true) must NOT be called before first-run tutorial modal is dismissed",
      );
      assert.equal(
        afterAutoOpen.lastVisible,
        false,
        "Expected game view to hide when tutorial auto-opens",
      );

      // Closing tutorial via Escape restores bounds + visibility
      await page.keyboard.press("Escape");
      await page.locator("#tutorialModal").waitFor({ state: "hidden" });

      const afterClose = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: {
            bounds: Array<{ x: number; y: number; width: number; height: number }>;
            visible: boolean[];
          };
        };
        return {
          boundsCount: w.__gcwDesktopCalls.bounds.length,
          lastVisible: w.__gcwDesktopCalls.visible.at(-1),
        };
      });
      assert.equal(
        afterClose.lastVisible,
        true,
        "Expected game view to restore visibility when tutorial closes",
      );
      assert.ok(
        afterClose.boundsCount > afterAutoOpen.boundsCount,
        "Expected stage bounds to re-sync when restoring game view after modal closes",
      );
    } finally {
      await page.close();
      await app.close();
      await fs.rm(firstLoadDir, { recursive: true, force: true });
    }
  });

  it("hides WebContentsView when ANY panel modal opens and restores only after all modals close", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    try {
      await injectFakeDesktopBridge(page);
      await mountAppInPage(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      // Initially visible
      const initialVisible = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { visible: boolean[] };
        };
        return w.__gcwDesktopCalls.visible.at(-1);
      });
      assert.equal(initialVisible, true);

      // Open tutorial modal first, then open a second generic panel modal on top
      await page.locator("#tutorialBtn").click();
      await page.locator("#tutorialModal").waitFor({ state: "visible" });

      await page.evaluate(() => {
        const modal = document.createElement("div");
        modal.id = "customPanelModal";
        modal.className = "modal-backdrop";
        modal.setAttribute("role", "dialog");
        modal.setAttribute("aria-modal", "true");
        document.body.appendChild(modal);
      });
      await page.waitForTimeout(40);

      const afterBothOpen = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { visible: boolean[]; bounds: unknown[] };
        };
        return {
          lastVisible: w.__gcwDesktopCalls.visible.at(-1),
          boundsCount: w.__gcwDesktopCalls.bounds.length,
        };
      });
      assert.equal(
        afterBothOpen.lastVisible,
        false,
        "Expected game view to be hidden while panel modals are open",
      );

      // Close custom modal: tutorial modal is still open, so game view MUST remain hidden
      await page.evaluate(() => {
        const modal = document.getElementById("customPanelModal");
        if (modal) {
          modal.hidden = true;
        }
      });
      await page.waitForTimeout(40);

      const whileTutorialStillOpen = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { visible: boolean[] };
        };
        return w.__gcwDesktopCalls.visible.at(-1);
      });
      assert.equal(
        whileTutorialStillOpen,
        false,
        "Expected game view to stay hidden while tutorial modal is still open",
      );

      // Now close tutorial modal -> game view restores and re-syncs bounds
      await page.locator("#tutorialCloseBtn").click();
      await page.locator("#tutorialModal").waitFor({ state: "hidden" });
      await page.waitForTimeout(40);

      const afterAllClosed = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { visible: boolean[]; bounds: unknown[] };
        };
        return {
          lastVisible: w.__gcwDesktopCalls.visible.at(-1),
          boundsCount: w.__gcwDesktopCalls.bounds.length,
        };
      });
      assert.equal(
        afterAllClosed.lastVisible,
        true,
        "Expected game view to restore once all panel modals are closed",
      );
      assert.ok(
        afterAllClosed.boundsCount > afterBothOpen.boundsCount,
        "Expected stage bounds to re-sync when all panel modals close",
      );

      // Verify a CSS-hidden modal (display: none without [hidden]) does NOT falsely hide the game view
      await page.evaluate(() => {
        const cssHiddenModal = document.createElement("div");
        cssHiddenModal.id = "cssHiddenPanelModal";
        cssHiddenModal.className = "modal-backdrop";
        cssHiddenModal.setAttribute("role", "dialog");
        cssHiddenModal.setAttribute("aria-modal", "true");
        cssHiddenModal.style.display = "none";
        document.body.appendChild(cssHiddenModal);
      });
      await page.waitForTimeout(40);

      const afterCssHiddenModal = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { visible: boolean[] };
        };
        return w.__gcwDesktopCalls.visible.at(-1);
      });
      assert.equal(
        afterCssHiddenModal,
        true,
        "Expected CSS-hidden modal (display: none) not to hide game view",
      );

      // Finally verify a standalone non-tutorial modal (<dialog open>) also hides & restores
      await page.evaluate(() => {
        const dialog = document.createElement("dialog");
        dialog.id = "standaloneDialog";
        dialog.setAttribute("open", "");
        document.body.appendChild(dialog);
      });
      await page.waitForTimeout(40);

      const afterDialogOpen = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { visible: boolean[] };
        };
        return w.__gcwDesktopCalls.visible.at(-1);
      });
      assert.equal(
        afterDialogOpen,
        false,
        "Expected standalone <dialog open> to hide game view",
      );

      await page.evaluate(() => {
        document.getElementById("standaloneDialog")?.remove();
      });
      await page.waitForTimeout(40);

      const afterDialogRemoved = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { visible: boolean[] };
        };
        return w.__gcwDesktopCalls.visible.at(-1);
      });
      assert.equal(
        afterDialogRemoved,
        true,
        "Expected removing standalone <dialog> to restore game view",
      );
    } finally {
      await page.close();
      await app.close();
    }
  });

  it("disables stage quick controls safely in web mode while preserving devMode visibility gating", async () => {
    const devApp = createUiApp({ dataDir: tempDataDir, isPackaged: false });
    const devPage = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    try {
      await mountAppInPage(devPage, devApp);
      await devPage.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const reloadBtn = devPage.locator("#telemetryStrip #reloadGameBtn");
      const devToolsBtn = devPage.locator(
        "#telemetryStrip #openGameDevToolsBtn",
      );

      assert.equal(await reloadBtn.isVisible(), true);
      assert.equal(await reloadBtn.isDisabled(), true);
      assert.equal(await devToolsBtn.isVisible(), true);
      assert.equal(await devToolsBtn.isDisabled(), true);
    } finally {
      await devPage.close();
      await devApp.close();
    }
  });
});
