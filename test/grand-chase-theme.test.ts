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
import { APP_WINDOW_BACKGROUND_COLOR } from "../src/desktop/window-style.js";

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

describe("Visual Ticket 03: Grand Chase petrol-blue theme & dynamic header title", () => {
  let tempDataDir: string;
  let browser: Browser;

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-theme-test-"));
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  it("declares data-theme='azul', theme-color #15303b, and contains zero external http(s) asset URLs", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      const htmlRes = await dispatchRequest(app, "GET", "/");
      assert.equal(htmlRes.status, 200);
      const html = htmlRes.body.toString("utf-8");

      const externalUrls = html.match(/https?:\/\/[^\s"'<>)]+/gi) ?? [];
      assert.deepEqual(
        externalUrls,
        [],
        `Dashboard HTML must be 100% offline with zero external URLs, found: ${externalUrls.join(", ")}`,
      );

      await mountAppInPage(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const themeAttr = await page.locator("html").getAttribute("data-theme");
      assert.equal(themeAttr, "azul");

      const themeColor = await page
        .locator('meta[name="theme-color"]')
        .getAttribute("content");
      assert.equal(themeColor, "#15303b");
    } finally {
      await page.close();
      await app.close();
    }
  });

  it("displays clean 'GCW Automation' title in packaged mode and includes 'Diagnóstico' in dev mode", async () => {
    const packagedApp = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const packagedPage = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    try {
      await mountAppInPage(packagedPage, packagedApp);
      const settingsLoaded = packagedPage.waitForResponse((res) =>
        res.url().endsWith("/api/settings"),
      );
      await packagedPage.goto("http://gcw.local/", {
        waitUntil: "domcontentloaded",
      });
      await settingsLoaded;
      await packagedPage.waitForTimeout(50);

      const packagedTitleLoc = packagedPage.locator("#headerTitle");
      assert.equal(await packagedTitleLoc.count(), 1, "Expected #headerTitle element");
      const packagedHeader = (await packagedTitleLoc.textContent())?.trim() ?? "";
      assert.equal(packagedHeader, "GCW Automation");
      assert.equal(packagedHeader.includes("Diagnóstico"), false);
      assert.equal(await packagedPage.title(), "GCW Automation");
    } finally {
      await packagedPage.close();
      await packagedApp.close();
    }

    const devApp = createUiApp({ dataDir: tempDataDir, isPackaged: false });
    const devPage = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    try {
      await mountAppInPage(devPage, devApp);
      const settingsLoaded = devPage.waitForResponse((res) =>
        res.url().endsWith("/api/settings"),
      );
      await devPage.goto("http://gcw.local/", {
        waitUntil: "domcontentloaded",
      });
      await settingsLoaded;
      await devPage.waitForTimeout(50);

      const devTitleLoc = devPage.locator("#headerTitle");
      assert.equal(await devTitleLoc.count(), 1, "Expected #headerTitle element");
      const devHeader = (await devTitleLoc.textContent())?.trim() ?? "";
      assert.equal(devHeader, "GCW Automation · Painel de Controle & Diagnóstico");
      assert.equal(devHeader.includes("Diagnóstico"), true);
    } finally {
      await devPage.close();
      await devApp.close();
    }
  });

  it("configures Electron BrowserWindow backgroundColor to #0b1921 in src/desktop/main.ts", async () => {
    const mainTsPath = path.resolve(process.cwd(), "src/desktop/main.ts");
    const source = await fs.readFile(mainTsPath, "utf-8");
    assert.equal(APP_WINDOW_BACKGROUND_COLOR, "#0b1921");
    assert.match(source, /backgroundColor:\s*APP_WINDOW_BACKGROUND_COLOR/);
  });
});
