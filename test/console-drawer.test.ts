import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { computeEmbeddedStageBounds } from "../src/desktop/stage-layout.js";
import type { UiApp } from "../src/ui/server.js";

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

describe("Ticket 04: Collapsible bottom drawer for Console ao Vivo & Diagnostics", () => {
  let tempDataDir = "";
  let artifactsDir = "";
  let browser: Browser;
  let createUiApp: typeof import("../src/ui/server.js").createUiApp;

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-drawer-test-"));
    artifactsDir = path.join(tempDataDir, "artifacts");
    process.env.GCW_DATA_DIR = tempDataDir;
    const { updateUserSettings } = await import("../src/core/user-settings.js");
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    const serverMod = await import("../src/ui/server.js");
    createUiApp = serverMod.createUiApp;
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    delete process.env.GCW_DATA_DIR;
    if (tempDataDir) {
      await fs.rm(tempDataDir, { recursive: true, force: true });
    }
  });

  it("starts collapsed on load with a slim footer bar showing last-line preview, error badge, and expand toggle", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    try {
      await mountAppInPage(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const drawer = page.locator("#consoleDrawer");
      const toggleBtn = page.locator("#consoleDrawerToggleBtn");
      const preview = page.locator("#consoleLastLinePreview");
      const errorBadge = page.locator("#consoleErrorBadge");
      const body = page.locator("#consoleDrawerBody");

      assert.equal(await drawer.isVisible(), true);
      assert.equal(await toggleBtn.isVisible(), true);
      assert.equal(await toggleBtn.getAttribute("aria-expanded"), "false");
      assert.equal(await preview.isVisible(), true);
      assert.ok(((await preview.textContent()) ?? "").trim().length > 0);
      assert.equal(await errorBadge.isVisible(), true);
      assert.equal(await errorBadge.getAttribute("data-count"), "0");
      assert.equal(await body.isVisible(), false);

      // Slim footer bar height should stay compact (< 70px)
      const drawerBox = await drawer.boundingBox();
      assert.ok(drawerBox, "Expected #consoleDrawer bounding box");
      assert.ok(
        drawerBox.height <= 70,
        `Expected collapsed drawer height <= 70px, got ${drawerBox.height}px`,
      );
    } finally {
      await page.close();
      await app.close();
    }
  });

  it("updates last-line preview and error/failure badge while collapsed, and reveals full console history when expanded", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    const sseBody = [
      'data: {"kind":"status","mode":"running"}',
      'data: {"kind":"log","level":"info","message":"[Run 1/2] Iniciando tentativa..."}',
      'data: {"kind":"log","level":"error","message":"Timeout ao detectar portal do boss"}',
      'data: {"kind":"progress","type":"run-failure","workflow":"berkas","characterId":"lass","runIndex":1,"victories":0,"defeats":0,"failures":1}',
      "",
    ].join("\n\n");

    try {
      await mountAppInPage(page, app, sseBody);
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await page.waitForTimeout(80);

      const preview = page.locator("#consoleLastLinePreview");
      const errorBadge = page.locator("#consoleErrorBadge");
      const toggleBtn = page.locator("#consoleDrawerToggleBtn");
      const body = page.locator("#consoleDrawerBody");

      // Still collapsed, but preview and badge reflect the latest events
      assert.equal(await body.isVisible(), false);
      const previewText = (await preview.textContent()) ?? "";
      assert.match(previewText, /Timeout ao detectar portal do boss/);
      assert.ok(
        await preview.evaluate((el) => el.classList.contains("preview-err")),
        "Expected preview to highlight error level",
      );
      assert.equal(await errorBadge.getAttribute("data-count"), "2");
      assert.match((await errorBadge.textContent()) ?? "", /2 erros/i);
      assert.ok(
        await errorBadge.evaluate((el) => el.classList.contains("has-errors")),
        "Expected error badge to have .has-errors styling",
      );

      // Expanding reveals full log history inside #logsBox
      await toggleBtn.click();
      assert.equal(await toggleBtn.getAttribute("aria-expanded"), "true");
      assert.equal(await body.isVisible(), true);
      const logsText = (await page.locator("#logsBox").textContent()) ?? "";
      assert.match(logsText, /Iniciando tentativa/);
      assert.match(logsText, /Timeout ao detectar portal do boss/);

      // Collapsing hides the drawer body again
      await toggleBtn.click();
      assert.equal(await toggleBtn.getAttribute("aria-expanded"), "false");
      assert.equal(await body.isVisible(), false);
    } finally {
      await page.close();
      await app.close();
    }
  });

  it("shows only Console ao Vivo in packaged mode and switchable Console + Diagnostics (artifacts/) tabs in devMode", async () => {
    // Prepare a failure artifact fixture in artifactsDir
    const fixtureDir = path.join(artifactsDir, "berkas-lass-run1-2026-01-01");
    await fs.mkdir(fixtureDir, { recursive: true });
    await fs.writeFile(
      path.join(fixtureDir, "failure.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    // 1. Packaged mode: only Console ao Vivo, no Diagnostics tab or panel
    const packagedApp = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const packagedPage = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    try {
      await mountAppInPage(packagedPage, packagedApp);
      await packagedPage.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await packagedPage.locator("#consoleDrawerToggleBtn").click();

      assert.equal(
        await packagedPage.locator("#consoleTabBtn").isVisible(),
        true,
      );
      assert.equal(
        await packagedPage.locator("#consoleTabPanel").isVisible(),
        true,
      );
      assert.equal(
        await packagedPage.locator("#diagnosticsTabBtn").isVisible(),
        false,
        "Diagnostics tab button must remain hidden in packaged mode",
      );
      assert.equal(
        await packagedPage.locator("#diagnosticsCard").isVisible(),
        false,
        "Diagnostics panel must remain hidden in packaged mode",
      );
    } finally {
      await packagedPage.close();
      await packagedApp.close();
    }

    // 2. Dev mode: switchable Console ao Vivo & Diagnostics (artifacts/) tabs
    const devApp = createUiApp({ dataDir: tempDataDir, isPackaged: false });
    const devPage = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    try {
      await mountAppInPage(devPage, devApp);
      await devPage.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await devPage.locator("#consoleDrawerToggleBtn").click();

      const consoleTab = devPage.locator("#consoleTabBtn");
      const diagTab = devPage.locator("#diagnosticsTabBtn");
      const consolePanel = devPage.locator("#consoleTabPanel");
      const diagPanel = devPage.locator("#diagnosticsCard");

      assert.equal(await consoleTab.isVisible(), true);
      assert.equal(await diagTab.isVisible(), true);
      assert.equal(await consoleTab.getAttribute("aria-selected"), "true");
      assert.equal(await diagTab.getAttribute("aria-selected"), "false");
      assert.equal(await consolePanel.isVisible(), true);
      assert.equal(await diagPanel.isVisible(), false);

      // Switch to Diagnostics tab and verify artifacts listing + screenshot
      await diagTab.click();
      await devPage.waitForTimeout(80);
      assert.equal(await diagTab.getAttribute("aria-selected"), "true");
      assert.equal(await consoleTab.getAttribute("aria-selected"), "false");
      assert.equal(await consolePanel.isVisible(), false);
      assert.equal(await diagPanel.isVisible(), true);

      const diagText = (await devPage.locator("#diagList").textContent()) ?? "";
      assert.match(diagText, /berkas-lass-run1-2026-01-01/);
      const diagImgCount = await devPage.locator("#diagList img").count();
      assert.equal(diagImgCount, 1);

      // Switch back to Console ao Vivo tab
      await consoleTab.click();
      assert.equal(await consoleTab.getAttribute("aria-selected"), "true");
      assert.equal(await consolePanel.isVisible(), true);
      assert.equal(await diagPanel.isVisible(), false);
    } finally {
      await devPage.close();
      await devApp.close();
    }
  });

  it("recalculates Electron stage bounds and 16:9 zoomFactor immediately on expand/collapse without overlapping the game", async () => {
    for (const viewport of [
      { width: 1920, height: 1080 },
      { width: 1366, height: 768 },
    ]) {
      const app = createUiApp({ dataDir: tempDataDir, isPackaged: false });
      const page = await browser.newPage({ viewport });
      try {
        await page.addInitScript(() => {
          const w = window as unknown as Record<string, unknown>;
          const boundsCalls: Array<{
            x: number;
            y: number;
            width: number;
            height: number;
          }> = [];
          w.__gcwDrawerBoundsCalls = boundsCalls;
          w.gcwDesktop = {
            isElectron: true,
            setStageBounds(rect: {
              x: number;
              y: number;
              width: number;
              height: number;
            }) {
              boundsCalls.push(rect);
            },
            setGameVisible() {},
            reloadGame() {},
            openGameDevTools() {},
          };
        });

        await mountAppInPage(page, app);
        await page.goto("http://gcw.local/", { waitUntil: "networkidle" });
        await page.waitForTimeout(80);

        const getBoundsCalls = () =>
          page.evaluate(() => {
            const w = window as unknown as {
              __gcwDrawerBoundsCalls: Array<{
                x: number;
                y: number;
                width: number;
                height: number;
              }>;
            };
            return w.__gcwDrawerBoundsCalls.slice();
          });

        const initialCalls = await getBoundsCalls();
        assert.ok(initialCalls.length >= 1);
        const collapsedRect = initialCalls.at(-1)!;
        const collapsedDrawerBox = await page
          .locator("#consoleDrawer")
          .boundingBox();
        assert.ok(collapsedDrawerBox);
        assert.ok(
          collapsedRect.y + collapsedRect.height <= collapsedDrawerBox.y + 1,
          `Collapsed stage (${collapsedRect.y + collapsedRect.height}) must not overlap drawer (${collapsedDrawerBox.y}) at ${viewport.width}x${viewport.height}`,
        );

        // Expand drawer
        const countBeforeExpand = initialCalls.length;
        await page.locator("#consoleDrawerToggleBtn").click();
        await page.waitForTimeout(80);

        const expandedCalls = await getBoundsCalls();
        assert.ok(
          expandedCalls.length > countBeforeExpand,
          `Expected setStageBounds to fire on drawer expand at ${viewport.width}x${viewport.height}`,
        );
        const expandedRect = expandedCalls.at(-1)!;
        const expandedDrawerBox = await page
          .locator("#consoleDrawer")
          .boundingBox();
        assert.ok(expandedDrawerBox);

        assert.ok(
          expandedRect.height < collapsedRect.height,
          `Expected stage height to shrink when drawer expands (${expandedRect.height} < ${collapsedRect.height}) at ${viewport.width}x${viewport.height}`,
        );
        assert.ok(
          expandedRect.y + expandedRect.height <= expandedDrawerBox.y + 1,
          `Expanded stage (${expandedRect.y + expandedRect.height}) must not overlap expanded drawer (${expandedDrawerBox.y}) at ${viewport.width}x${viewport.height}`,
        );

        const collapsedLayout = computeEmbeddedStageBounds(collapsedRect);
        const expandedLayout = computeEmbeddedStageBounds(expandedRect);
        assert.equal(collapsedLayout.isEmpty, false);
        assert.equal(expandedLayout.isEmpty, false);
        assert.ok(
          expandedLayout.zoomFactor < collapsedLayout.zoomFactor,
          `Expected 16:9 zoomFactor to decrease when drawer expands (${expandedLayout.zoomFactor} < ${collapsedLayout.zoomFactor}) at ${viewport.width}x${viewport.height}`,
        );
        assert.ok(
          expandedLayout.bounds.y + expandedLayout.bounds.height <=
            expandedDrawerBox.y + 1,
          `Computed 16:9 WebContentsView bottom must stay above expanded drawer at ${viewport.width}x${viewport.height}`,
        );

        // Collapse drawer again
        const countBeforeCollapse = expandedCalls.length;
        await page.locator("#consoleDrawerToggleBtn").click();
        await page.waitForTimeout(80);

        const recollapsedCalls = await getBoundsCalls();
        assert.ok(
          recollapsedCalls.length > countBeforeCollapse,
          `Expected setStageBounds to fire on drawer collapse at ${viewport.width}x${viewport.height}`,
        );
        const recollapsedRect = recollapsedCalls.at(-1)!;
        assert.ok(
          recollapsedRect.height > expandedRect.height,
          `Expected stage height to grow back on collapse (${recollapsedRect.height} > ${expandedRect.height}) at ${viewport.width}x${viewport.height}`,
        );
        assert.ok(
          Math.abs(recollapsedRect.height - collapsedRect.height) <= 2,
          `Expected recollapsed height (${recollapsedRect.height}) to match initial (${collapsedRect.height}) at ${viewport.width}x${viewport.height}`,
        );
      } finally {
        await page.close();
        await app.close();
      }
    }
  });
});
