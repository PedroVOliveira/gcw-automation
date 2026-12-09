import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { updateUserSettings } from "../src/core/user-settings.js";
import { computeEmbeddedStageBounds, type StageRect } from "../src/desktop/stage-layout.js";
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
  initialMode: string = "idle",
): Promise<void> {
  await page.route("http://gcw.local/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/events") {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: `data: {"kind":"status","mode":"${initialMode}"}\n\n`,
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

async function installFakeDesktopBridge(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    const calls = {
      bounds: [] as StageRect[],
      visible: [] as boolean[],
    };
    w.__gcwDesktopCalls = calls;
    w.gcwDesktop = {
      isElectron: true,
      setStageBounds(rect: StageRect) {
        calls.bounds.push(rect);
      },
      setGameVisible(visible: boolean) {
        calls.visible.push(visible);
      },
      reloadGame() {},
      openGameDevTools() {},
    };
  });
}

async function getRecordedBounds(page: Page): Promise<StageRect[]> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __gcwDesktopCalls: { bounds: StageRect[] };
    };
    return w.__gcwDesktopCalls.bounds;
  });
}

describe("Ticket 05: Collapsible Config Sidebar for 14-inch laptops", () => {
  let tempDataDir: string;
  let browser: Browser;

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-sidebar-test-"));
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  it("collapses and re-expands the left config panel in 1 click and immediately recalculates setStageBounds", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    try {
      await installFakeDesktopBridge(page);
      await mountAppInPage(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await page.waitForTimeout(80);

      const configPanel = page.locator("#configPanel");
      const collapseBtn = page.locator("#collapseConfigBtn");
      const expandBtn = page.locator("#expandConfigBtn");

      assert.equal(await configPanel.isVisible(), true);
      assert.equal(await collapseBtn.isVisible(), true);
      assert.equal(await expandBtn.isVisible(), false);

      const boundsBefore = await getRecordedBounds(page);
      const countBefore = boundsBefore.length;
      const expandedRect = boundsBefore.at(-1)!;
      assert.ok(expandedRect, "Expected initial setStageBounds call");

      // 1-click collapse
      await collapseBtn.click();

      assert.equal(await configPanel.isVisible(), false);
      assert.equal(await expandBtn.isVisible(), true);

      const boundsAfterCollapse = await getRecordedBounds(page);
      assert.ok(
        boundsAfterCollapse.length > countBefore,
        "Expected setStageBounds to be called immediately on collapse",
      );
      const collapsedRect = boundsAfterCollapse.at(-1)!;
      assert.ok(
        collapsedRect.width > expandedRect.width + 300,
        `Expected stage width to expand substantially on collapse (${collapsedRect.width} vs ${expandedRect.width})`,
      );

      const countBeforeExpand = boundsAfterCollapse.length;

      // 1-click re-expand
      await expandBtn.click();

      assert.equal(await configPanel.isVisible(), true);
      assert.equal(await expandBtn.isVisible(), false);

      const boundsAfterExpand = await getRecordedBounds(page);
      assert.ok(
        boundsAfterExpand.length > countBeforeExpand,
        "Expected setStageBounds to be called immediately on expand",
      );
      const restoredRect = boundsAfterExpand.at(-1)!;
      assert.ok(
        Math.abs(restoredRect.width - expandedRect.width) <= 2,
        `Expected stage width to restore on expand (${restoredRect.width} vs ${expandedRect.width})`,
      );
    } finally {
      await page.close();
      await app.close();
    }
  });

  for (const viewport of [
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
  ]) {
    it(`increases 16:9 WebContentsView bounds and zoomFactor without overflow on 14-inch viewport ${viewport.width}x${viewport.height}`, async () => {
      const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
      const page = await browser.newPage({ viewport });
      try {
        await installFakeDesktopBridge(page);
        await mountAppInPage(page, app);
        await page.goto("http://gcw.local/", { waitUntil: "networkidle" });
        await page.waitForTimeout(80);

        const expandedOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        assert.ok(
          expandedOverflow <= 0,
          `Expected no horizontal scrollbar when expanded on ${viewport.width}x${viewport.height}, overflow=${expandedOverflow}px`,
        );

        const expandedRect = (await getRecordedBounds(page)).at(-1)!;
        const expandedLayout = computeEmbeddedStageBounds(expandedRect);

        await page.locator("#collapseConfigBtn").click();
        await page.waitForTimeout(50);

        const collapsedOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        assert.ok(
          collapsedOverflow <= 0,
          `Expected no horizontal scrollbar when collapsed on ${viewport.width}x${viewport.height}, overflow=${collapsedOverflow}px`,
        );

        const collapsedRect = (await getRecordedBounds(page)).at(-1)!;
        const collapsedLayout = computeEmbeddedStageBounds(collapsedRect);

        assert.ok(
          collapsedLayout.bounds.width > expandedLayout.bounds.width + 100,
          `Expected 16:9 game width to increase visibly on ${viewport.width}x${viewport.height}: ${expandedLayout.bounds.width} -> ${collapsedLayout.bounds.width}`,
        );
        assert.ok(
          collapsedLayout.bounds.height > expandedLayout.bounds.height + 50,
          `Expected 16:9 game height to increase visibly on ${viewport.width}x${viewport.height}: ${expandedLayout.bounds.height} -> ${collapsedLayout.bounds.height}`,
        );
        assert.ok(
          collapsedLayout.zoomFactor > expandedLayout.zoomFactor + 0.08,
          `Expected zoomFactor to increase visibly on ${viewport.width}x${viewport.height}: ${expandedLayout.zoomFactor.toFixed(3)} -> ${collapsedLayout.zoomFactor.toFixed(3)}`,
        );

        // Verify fitted 16:9 bounds fit cleanly inside the viewport without clipping
        assert.ok(collapsedLayout.bounds.x >= 0);
        assert.ok(collapsedLayout.bounds.y >= 0);
        assert.ok(
          collapsedLayout.bounds.x + collapsedLayout.bounds.width <=
            viewport.width,
          `Expected game bounds to fit horizontally (${collapsedLayout.bounds.x + collapsedLayout.bounds.width} <= ${viewport.width})`,
        );
        assert.ok(
          collapsedLayout.bounds.y + collapsedLayout.bounds.height <=
            viewport.height,
          `Expected game bounds to fit vertically (${collapsedLayout.bounds.y + collapsedLayout.bounds.height} <= ${viewport.height})`,
        );
      } finally {
        await page.close();
        await app.close();
      }
    });
  }

  it("exposes status and quick Pause/Resume control in the top bar while collapsed", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });

    // 1. Running mode: header Pause button sends POST /api/pause when collapsed
    const runningPage = await browser.newPage({
      viewport: { width: 1366, height: 768 },
    });
    const postedEndpoints: string[] = [];
    try {
      await installFakeDesktopBridge(runningPage);
      await runningPage.route("http://gcw.local/**", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === "/api/events") {
          await route.fulfill({
            status: 200,
            contentType: "text/event-stream",
            body: 'data: {"kind":"status","mode":"running"}\n\n',
          });
          return;
        }
        if (url.pathname === "/api/pause" || url.pathname === "/api/resume") {
          postedEndpoints.push(`${req.method()} ${url.pathname}`);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: '{"ok":true}',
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

      await runningPage.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await runningPage.waitForTimeout(80);

      const headerPauseBtn = runningPage.locator("#headerPauseBtn");
      assert.equal(await headerPauseBtn.isVisible(), false);

      await runningPage.locator("#collapseConfigBtn").click();

      assert.equal(await runningPage.locator("#statusText").isVisible(), true);
      assert.equal(
        (await runningPage.locator("#statusText").textContent())?.trim(),
        "Executando",
      );
      assert.equal(await headerPauseBtn.isVisible(), true);
      assert.equal(await headerPauseBtn.isDisabled(), false);
      assert.equal((await headerPauseBtn.textContent())?.trim(), "Pausar");

      await headerPauseBtn.click();
      await runningPage.waitForTimeout(50);
      assert.deepEqual(postedEndpoints, ["POST /api/pause"]);

      await runningPage.locator("#expandConfigBtn").click();
      assert.equal(await headerPauseBtn.isVisible(), false);
    } finally {
      await runningPage.close();
    }

    // 2. Paused mode: header button switches to "Retomar" and sends POST /api/resume
    const pausedPage = await browser.newPage({
      viewport: { width: 1366, height: 768 },
    });
    const pausedPosts: string[] = [];
    try {
      await installFakeDesktopBridge(pausedPage);
      await pausedPage.route("http://gcw.local/**", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === "/api/events") {
          await route.fulfill({
            status: 200,
            contentType: "text/event-stream",
            body: 'data: {"kind":"status","mode":"paused"}\n\n',
          });
          return;
        }
        if (url.pathname === "/api/pause" || url.pathname === "/api/resume") {
          pausedPosts.push(`${req.method()} ${url.pathname}`);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: '{"ok":true}',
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

      await pausedPage.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await pausedPage.waitForTimeout(80);
      await pausedPage.locator("#collapseConfigBtn").click();

      const headerPauseBtn = pausedPage.locator("#headerPauseBtn");
      assert.equal(await headerPauseBtn.isVisible(), true);
      assert.equal(await headerPauseBtn.isDisabled(), false);
      assert.equal((await headerPauseBtn.textContent())?.trim(), "Retomar");
      assert.equal(
        (await pausedPage.locator("#statusText").textContent())?.trim(),
        "Pausado",
      );

      await headerPauseBtn.click();
      await pausedPage.waitForTimeout(50);
      assert.deepEqual(pausedPosts, ["POST /api/resume"]);
    } finally {
      await pausedPage.close();
      await app.close();
    }
  });
});
