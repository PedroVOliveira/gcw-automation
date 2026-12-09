import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import {
  loadUserSettings,
  updateUserSettings,
} from "../src/core/user-settings.js";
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

async function routeDashboardRequests(page: Page, app: UiApp): Promise<void> {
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

describe("Ticket 06: Onboarding tutorial modal", () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
  });

  it("auto-opens on first load when tutorialSeen is false, navigates through all 5 steps, persists tutorialSeen: true on conclude, and does not auto-open on reload", async () => {
    const tempDataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "gcw-tutorial-first-"),
    );
    const app = createUiApp({ dataDir: tempDataDir });
    const page = await browser.newPage();

    try {
      await routeDashboardRequests(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "domcontentloaded" });

      const modal = page.locator("#tutorialModal");
      await modal.waitFor({ state: "visible", timeout: 3000 });

      const stepIndicator = page.locator("#tutorialStepIndicator");
      const prevBtn = page.locator("#tutorialPrevBtn");
      const nextBtn = page.locator("#tutorialNextBtn");

      // Step 1 of 5
      assert.match((await stepIndicator.textContent()) ?? "", /Passo 1 de 5/i);
      assert.equal(await prevBtn.isDisabled(), true);
      assert.match((await nextBtn.textContent()) ?? "", /Pr[óo]ximo/i);
      assert.match((await modal.textContent()) ?? "", /login/i);

      // Step 2 of 5
      await nextBtn.click();
      assert.match((await stepIndicator.textContent()) ?? "", /Passo 2 de 5/i);
      assert.equal(await prevBtn.isDisabled(), false);
      assert.match((await modal.textContent()) ?? "", /Workflow/i);

      // Go back to Step 1 and forward again to verify Anterior works
      await prevBtn.click();
      assert.match((await stepIndicator.textContent()) ?? "", /Passo 1 de 5/i);
      await nextBtn.click();
      assert.match((await stepIndicator.textContent()) ?? "", /Passo 2 de 5/i);

      // Step 3 of 5 (Keybindings)
      await nextBtn.click();
      assert.match((await stepIndicator.textContent()) ?? "", /Passo 3 de 5/i);
      assert.match((await modal.textContent()) ?? "", /Keybindings/i);

      // Step 4 of 5 (Pause / Apply / Stop)
      await nextBtn.click();
      assert.match((await stepIndicator.textContent()) ?? "", /Passo 4 de 5/i);
      assert.match((await modal.textContent()) ?? "", /Pausar/i);
      assert.match((await modal.textContent()) ?? "", /Aplicar altera/i);
      assert.match((await modal.textContent()) ?? "", /For[çc]ar parada agora/i);

      // Step 5 of 5 (Best practices + Concluir)
      await nextBtn.click();
      assert.match((await stepIndicator.textContent()) ?? "", /Passo 5 de 5/i);
      assert.match((await nextBtn.textContent()) ?? "", /Concluir/i);
      assert.match((await modal.textContent()) ?? "", /Como usar/i);

      // Conclude persists tutorialSeen: true and closes modal
      const putPromise = page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/settings") &&
          res.request().method() === "PUT",
      );
      await nextBtn.click();
      const putRes = await putPromise;
      assert.equal(putRes.status(), 200);

      await modal.waitFor({ state: "hidden", timeout: 3000 });

      const persisted = await loadUserSettings(tempDataDir);
      assert.equal(persisted.tutorialSeen, true);

      // Reload page: modal must NOT auto-open
      const settingsPromise = page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/settings") &&
          res.request().method() === "GET",
      );
      await page.reload({ waitUntil: "domcontentloaded" });
      await settingsPromise;
      await page.waitForTimeout(100);

      assert.equal(await modal.isVisible(), false);
    } finally {
      await page.close();
      await app.close();
      await fs.rm(tempDataDir, { recursive: true, force: true });
    }
  });

  it("opens on demand when clicking #tutorialBtn ('Como usar') even after tutorialSeen is true, and closes with Escape without conflicting with keybind capture", async () => {
    const tempDataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "gcw-tutorial-ondemand-"),
    );
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    const app = createUiApp({ dataDir: tempDataDir });
    const page = await browser.newPage();

    try {
      await routeDashboardRequests(page, app);
      const settingsPromise = page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/settings") &&
          res.request().method() === "GET",
      );
      await page.goto("http://gcw.local/", { waitUntil: "domcontentloaded" });
      await settingsPromise;
      await page.waitForTimeout(100);

      const modal = page.locator("#tutorialModal");
      const tutorialBtn = page.locator("#tutorialBtn");

      // Should NOT auto-open when tutorialSeen is already true
      assert.equal(await modal.isVisible(), false);
      assert.equal(await tutorialBtn.isVisible(), true);
      assert.match((await tutorialBtn.textContent()) ?? "", /Como usar/i);

      // Verify keybind capture Escape still works normally without opening/touching modal
      const leftKeyBtn = page.locator('.keybind-btn[data-keybind="left"]');
      await leftKeyBtn.click();
      assert.equal(
        await leftKeyBtn.evaluate((el) => el.classList.contains("capturing")),
        true,
      );
      await page.keyboard.press("Escape");
      assert.equal(
        await leftKeyBtn.evaluate((el) => el.classList.contains("capturing")),
        false,
      );
      assert.equal(await modal.isVisible(), false);

      // Clicking "Como usar" opens modal at step 1
      await tutorialBtn.click();
      await modal.waitFor({ state: "visible", timeout: 3000 });
      assert.match(
        (await page.locator("#tutorialStepIndicator").textContent()) ?? "",
        /Passo 1 de 5/i,
      );

      // Pressing Escape closes the modal
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "hidden", timeout: 3000 });

      // Clicking "Como usar" again and closing via × button works
      await tutorialBtn.click();
      await modal.waitFor({ state: "visible", timeout: 3000 });
      await page.locator("#tutorialCloseBtn").click();
      await modal.waitFor({ state: "hidden", timeout: 3000 });
    } finally {
      await page.close();
      await app.close();
      await fs.rm(tempDataDir, { recursive: true, force: true });
    }
  });

  it("persists tutorialSeen: true when closed early via close button on first load", async () => {
    const tempDataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "gcw-tutorial-early-close-"),
    );
    const app = createUiApp({ dataDir: tempDataDir });
    const page = await browser.newPage();

    try {
      await routeDashboardRequests(page, app);
      await page.goto("http://gcw.local/", { waitUntil: "domcontentloaded" });

      const modal = page.locator("#tutorialModal");
      await modal.waitFor({ state: "visible", timeout: 3000 });

      const putPromise = page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/settings") &&
          res.request().method() === "PUT",
      );
      await page.locator("#tutorialCloseBtn").click();
      const putRes = await putPromise;
      assert.equal(putRes.status(), 200);
      await modal.waitFor({ state: "hidden", timeout: 3000 });

      const persisted = await loadUserSettings(tempDataDir);
      assert.equal(persisted.tutorialSeen, true);
    } finally {
      await page.close();
      await app.close();
      await fs.rm(tempDataDir, { recursive: true, force: true });
    }
  });
});
