import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import {
  BERKAS_CONSTANTS,
  ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY,
} from "../src/core/constants.js";
import { updateUserSettings } from "../src/core/user-settings.js";
import { createUiApp, type UiApp } from "../src/ui/server.js";
import { clickLogicalPoint } from "../src/workflows/dungeon-base.js";
import {
  computeEmbeddedStageBounds,
  DEFAULT_LOGICAL_VIEWPORT,
  type StageRect,
} from "../src/desktop/stage-layout.js";
import {
  GameViewController,
  type GameViewAdapter,
} from "../src/desktop/game-view-controller.js";

describe("Ticket 01: Embedded 16:9 stage bounds & zoomFactor calculation", () => {
  it("scales 1280x720 proportionally for a 14-inch laptop stage (1366x768 window)", () => {
    // Typical 1366x768 maximized window: ~400px sidebar + padding leaves ~918x640 stage
    const result = computeEmbeddedStageBounds({
      x: 424,
      y: 72,
      width: 918,
      height: 640,
    });

    // Width-constrained: 918 / 1280 = 0.7171875 -> 918 x 516
    assert.equal(result.bounds.width, 918);
    assert.equal(result.bounds.height, 516);
    assert.equal(result.bounds.x, 424);
    assert.equal(result.bounds.y, 72 + Math.round((640 - 516) / 2));
    assert.ok(
      Math.abs(result.zoomFactor - 918 / 1280) < 1e-6,
      `Expected zoomFactor ~${918 / 1280}, got ${result.zoomFactor}`,
    );
    assert.ok(result.bounds.width <= 918);
    assert.ok(result.bounds.height <= 640);
    assert.equal(result.isEmpty, false);
  });

  it("scales 1280x720 proportionally for a Full HD stage (1920x1080 window)", () => {
    // Typical 1920x1080 maximized window: ~400px sidebar + padding leaves ~1472x940 stage
    const result = computeEmbeddedStageBounds({
      x: 424,
      y: 72,
      width: 1472,
      height: 940,
    });

    // Width-constrained: 1472 / 1280 = 1.15 -> 1472 x 828
    assert.equal(result.bounds.width, 1472);
    assert.equal(result.bounds.height, 828);
    assert.equal(result.bounds.x, 424);
    assert.equal(result.bounds.y, 72 + Math.round((940 - 828) / 2));
    assert.ok(Math.abs(result.zoomFactor - 1.15) < 1e-6);
    assert.equal(result.isEmpty, false);
  });

  it("scales 1280x720 proportionally for a QHD stage (2560x1440 window)", () => {
    // Typical 2560x1440 maximized window: height-constrained or width-constrained 16:9
    const result = computeEmbeddedStageBounds({
      x: 424,
      y: 72,
      width: 2112,
      height: 1188,
    });

    // Exact 16:9 at 1.65x: 2112 x 1188
    assert.equal(result.bounds.width, 2112);
    assert.equal(result.bounds.height, 1188);
    assert.equal(result.bounds.x, 424);
    assert.equal(result.bounds.y, 72);
    assert.ok(Math.abs(result.zoomFactor - 1.65) < 1e-6);
    assert.equal(result.isEmpty, false);
  });

  it("centers horizontally (pillarbox) when the stage is wider than 16:9", () => {
    const result = computeEmbeddedStageBounds({
      x: 400,
      y: 80,
      width: 1600,
      height: 720,
    });

    // Height-constrained: 720 / 720 = 1.0 -> 1280 x 720 centered in 1600px width
    assert.equal(result.bounds.width, 1280);
    assert.equal(result.bounds.height, 720);
    assert.equal(result.bounds.x, 400 + 160);
    assert.equal(result.bounds.y, 80);
    assert.equal(result.zoomFactor, 1);
    assert.equal(result.isEmpty, false);
  });

  it("returns an empty layout without crashing for zero or negative stage dimensions", () => {
    const zero = computeEmbeddedStageBounds({ x: 100, y: 50, width: 0, height: 400 });
    assert.equal(zero.isEmpty, true);
    assert.equal(zero.bounds.width, 0);
    assert.equal(zero.bounds.height, 0);
    assert.equal(zero.zoomFactor, 1);

    const negative = computeEmbeddedStageBounds({ x: 100, y: 50, width: -10, height: -5 });
    assert.equal(negative.isEmpty, true);
    assert.equal(negative.bounds.width, 0);
    assert.equal(negative.bounds.height, 0);
  });

  it("uses 1280x720 as the default logical viewport", () => {
    assert.deepEqual(DEFAULT_LOGICAL_VIEWPORT, { width: 1280, height: 720 });
  });
});

function createFakeGameViewAdapter(): {
  adapter: GameViewAdapter;
  boundsCalls: StageRect[];
  zoomCalls: number[];
  visibleCalls: boolean[];
  reloadCount: number;
  devToolsCount: number;
} {
  const state = {
    boundsCalls: [] as StageRect[],
    zoomCalls: [] as number[],
    visibleCalls: [] as boolean[],
    reloadCount: 0,
    devToolsCount: 0,
    adapter: null as unknown as GameViewAdapter,
  };
  state.adapter = {
    setBounds(rect) {
      state.boundsCalls.push(rect);
    },
    setZoomFactor(factor) {
      state.zoomCalls.push(factor);
    },
    setVisible(visible) {
      state.visibleCalls.push(visible);
    },
    reload() {
      state.reloadCount += 1;
    },
    openDevTools() {
      state.devToolsCount += 1;
    },
  };
  return state;
}

describe("Ticket 01: GameViewController lifecycle & IPC commands", () => {
  it("applies computed 16:9 bounds and zoomFactor, and re-applies zoom after navigation", () => {
    const fake = createFakeGameViewAdapter();
    const controller = new GameViewController(fake.adapter, { isDevMode: true });

    controller.setStageBounds({ x: 400, y: 60, width: 1472, height: 940 });
    assert.equal(fake.boundsCalls.length, 1);
    assert.deepEqual(fake.boundsCalls[0], {
      x: 400,
      y: 116,
      width: 1472,
      height: 828,
    });
    assert.equal(fake.zoomCalls.length, 1);
    assert.ok(Math.abs(fake.zoomCalls[0]! - 1.15) < 1e-6);
    assert.equal(fake.visibleCalls.at(-1), true);

    controller.reapplyZoom();
    assert.equal(fake.zoomCalls.length, 2);
    assert.ok(Math.abs(fake.zoomCalls[1]! - 1.15) < 1e-6);
  });

  it("hides the view when setVisible(false) is called and restores bounds + zoom on setVisible(true)", () => {
    const fake = createFakeGameViewAdapter();
    const controller = new GameViewController(fake.adapter, { isDevMode: false });

    controller.setStageBounds({ x: 400, y: 60, width: 1280, height: 720 });
    controller.setVisible(false);
    assert.equal(fake.visibleCalls.at(-1), false);

    // Updating bounds while hidden should keep the view hidden until restored
    controller.setStageBounds({ x: 400, y: 60, width: 960, height: 540 });
    assert.equal(fake.visibleCalls.at(-1), false);

    controller.setVisible(true);
    assert.equal(fake.visibleCalls.at(-1), true);
    assert.deepEqual(fake.boundsCalls.at(-1), {
      x: 400,
      y: 60,
      width: 960,
      height: 540,
    });
    assert.ok(Math.abs(fake.zoomCalls.at(-1)! - 0.75) < 1e-6);
  });

  it("reloads the game view and gates openDevTools strictly to devMode", () => {
    const packagedFake = createFakeGameViewAdapter();
    const packagedController = new GameViewController(packagedFake.adapter, {
      isDevMode: false,
    });
    packagedController.reload();
    assert.equal(packagedFake.reloadCount, 1);
    assert.equal(packagedController.openDevTools(), false);
    assert.equal(packagedFake.devToolsCount, 0);

    const devFake = createFakeGameViewAdapter();
    const devController = new GameViewController(devFake.adapter, {
      isDevMode: true,
    });
    assert.equal(devController.openDevTools(), true);
    assert.equal(devFake.devToolsCount, 1);
  });
});

describe("Ticket 01: Electron main window, WebContentsView, and preload contract", () => {
  it("maximizes BrowserWindow without fullscreen/kiosk and embeds WebContentsView with persist:gcw-game loading GAME_LOBBY_URL", async () => {
    const mainSource = await fs.readFile(
      path.resolve(process.cwd(), "src/desktop/main.ts"),
      "utf-8",
    );
    assert.match(mainSource, /\.maximize\(\)/);
    assert.doesNotMatch(mainSource, /setFullScreen\(\s*true\s*\)/);
    assert.doesNotMatch(mainSource, /kiosk\s*:\s*true/);
    assert.match(mainSource, /new\s+WebContentsView\(/);
    assert.match(mainSource, /["']persist:gcw-game["']/);
    assert.match(mainSource, /partition\s*:/);
    assert.match(mainSource, /GAME_LOBBY_URL/);
    assert.match(mainSource, /preload\.cjs/);
  });

  it("exposes window.gcwDesktop API in src/desktop/preload.cts", async () => {
    const preloadSource = await fs.readFile(
      path.resolve(process.cwd(), "src/desktop/preload.cts"),
      "utf-8",
    );
    assert.match(preloadSource, /exposeInMainWorld\(\s*["']gcwDesktop["']/);
    assert.match(preloadSource, /isElectron\s*:\s*true/);
    assert.match(preloadSource, /setStageBounds/);
    assert.match(preloadSource, /setGameVisible/);
    assert.match(preloadSource, /reloadGame/);
    assert.match(preloadSource, /openGameDevTools/);
  });
});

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

async function mountAppInPage(page: Page, app: UiApp): Promise<void> {
  await page.route("http://gcw.local/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/events") {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: 'data: {"kind":"status","mode":"idle"}\n\n',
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

describe("Ticket 01: Full-width stage layout, web fallback & Electron bounds sync", () => {
  let tempDataDir: string;
  let browser: Browser;

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-stage-ui-test-"));
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  it("uses 100% available width with left config panel + right stage and shows web fallback when not in Electron", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    try {
      await mountAppInPage(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const gridBox = await page.locator(".grid").boundingBox();
      assert.ok(gridBox, "Expected .grid layout container");
      assert.ok(
        gridBox.width > 1800,
        `Expected full-width .grid (> 1800px on 1920px viewport), got ${gridBox.width}px`,
      );

      const stageBox = await page.locator("#gameStageSlot").boundingBox();
      assert.ok(stageBox, "Expected #gameStageSlot element");
      assert.ok(
        stageBox.width > 1200 && stageBox.height > 400,
        `Expected generous stage area on 1920x1080, got ${stageBox.width}x${stageBox.height}`,
      );

      const fallback = page.locator("#gameStageWebFallback");
      assert.equal(await fallback.isVisible(), true);
      const fallbackText = (await fallback.textContent()) ?? "";
      assert.match(fallbackText, /janela externa/i);
    } finally {
      await page.close();
      await app.close();
    }
  });

  it("hides web fallback in Electron mode, syncs stage bounds on load & resize, and toggles visibility with tutorial modal", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    try {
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

      await mountAppInPage(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await page.waitForTimeout(80);

      assert.equal(
        await page.locator("#gameStageWebFallback").isVisible(),
        false,
      );

      const initialCalls = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: {
            bounds: Array<{ x: number; y: number; width: number; height: number }>;
            visible: boolean[];
          };
        };
        return w.__gcwDesktopCalls;
      });
      assert.ok(
        initialCalls.bounds.length >= 1,
        "Expected setStageBounds to be called on initial layout",
      );
      const firstRect = initialCalls.bounds.at(-1)!;
      assert.ok(firstRect.width > 1200 && firstRect.height > 400);

      // Resize window to 14-inch laptop dimensions and verify bounds update
      await page.setViewportSize({ width: 1366, height: 768 });
      await page.waitForTimeout(100);

      const resizedCalls = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: {
            bounds: Array<{ x: number; y: number; width: number; height: number }>;
            visible: boolean[];
          };
        };
        return w.__gcwDesktopCalls;
      });
      const resizedRect = resizedCalls.bounds.at(-1)!;
      assert.ok(
        resizedRect.width < firstRect.width,
        `Expected stage width to shrink on resize (${resizedRect.width} < ${firstRect.width})`,
      );

      // Opening tutorial modal hides native WebContentsView; closing restores it
      await page.locator("#tutorialBtn").click();
      await page.locator("#tutorialCloseBtn").click();

      const visibilityCalls = await page.evaluate(() => {
        const w = window as unknown as {
          __gcwDesktopCalls: { visible: boolean[] };
        };
        return w.__gcwDesktopCalls.visible;
      });
      assert.ok(visibilityCalls.includes(false));
      assert.equal(visibilityCalls.at(-1), true);
    } finally {
      await page.close();
      await app.close();
    }
  });
});

describe("Coordinate accuracy under 16:9 zoom (clickLogicalPoint)", () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
  });

  it("hits calibrated 1280x720 targets accurately at 0.85x, 1.0x, and 1.25x zoom", async () => {
    const targets = [
      { id: "char-switch", ...BERKAS_CONSTANTS.roomCharSwitchPoint },
      { id: "slot-close-4", ...ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY[4][1] },
      { id: "slot-close-6", ...ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY[6][1] },
      { id: "diff-normal", ...BERKAS_CONSTANTS.difficultyButtons.normal },
      { id: "diff-master", ...BERKAS_CONSTANTS.difficultyButtons.master },
      { id: "center-canvas", x: 640, y: 360 },
    ];

    const buttonsHtml = targets
      .map(
        (t) =>
          `<button id="${t.id}" style="position:absolute;left:${t.x}px;top:${t.y}px;width:24px;height:24px;margin:0;padding:0;border:0;transform:translate(-50%,-50%)">${t.id}</button>`,
      )
      .join("");

    const html = `
      <!doctype html>
      <html>
        <head>
          <style>
            html, body { margin: 0; padding: 0; width: 1280px; height: 720px; overflow: hidden; position: relative; }
          </style>
        </head>
        <body>
          ${buttonsHtml}
          <script>
            window.__hits = [];
            document.addEventListener("click", (e) => {
              window.__hits.push(e.target && e.target.id ? e.target.id : "");
            });
          </script>
        </body>
      </html>
    `;

    for (const zoomFactor of [0.85, 1.0, 1.25]) {
      const width = Math.round(1280 * zoomFactor);
      const height = Math.round(720 * zoomFactor);
      const page = await browser.newPage({ viewport: { width, height } });
      try {
        await page.setContent(html);
        await page.evaluate((z) => {
          document.documentElement.style.zoom = String(z);
        }, zoomFactor);

        for (const target of targets) {
          await clickLogicalPoint(page, target.x, target.y);
        }

        const hits = await page.evaluate(
          () => (window as unknown as { __hits: string[] }).__hits,
        );
        assert.deepEqual(
          hits,
          targets.map((t) => t.id),
          `Expected all calibrated 1280x720 clicks to hit at CSS zoom ${zoomFactor}x`,
        );
      } finally {
        await page.close();
      }
    }

    // Also verify when Chromium PageScaleFactor is active (viewport 1600x900 @ 1.25x -> 1280x720 visual viewport)
    const scaledPage = await browser.newPage({
      viewport: { width: 1600, height: 900 },
    });
    try {
      await scaledPage.setContent(html);
      const cdp = await scaledPage.context().newCDPSession(scaledPage);
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.25 });

      for (const target of targets) {
        await clickLogicalPoint(scaledPage, target.x, target.y);
      }

      const hits = await scaledPage.evaluate(
        () => (window as unknown as { __hits: string[] }).__hits,
      );
      assert.deepEqual(
        hits,
        targets.map((t) => t.id),
        "Expected all calibrated 1280x720 clicks to hit under Chromium PageScaleFactor 1.25x",
      );
    } finally {
      await scaledPage.close();
    }
  });
});
