import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { WorkflowName } from "../src/core/constants.js";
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
  const req = Readable.from(body ? [Buffer.from(body, "utf-8")] : []) as unknown as IncomingMessage;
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

describe("Torre da Extinção: aviso das poções de Lisnar no painel", () => {
  let app: UiApp;
  let browser: Browser;
  let tempDataDir: string;
  const startedWorkflows: WorkflowName[] = [];

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-lisnar-notice-"));
    app = createUiApp({
      dataDir: tempDataDir,
      runAutomation: async (request) => {
        startedWorkflows.push(request.workflow);
      },
    });
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await app.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  async function openDashboard(): Promise<Page> {
    const page = await browser.newPage();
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
        contentType: captured.headers["content-type"] ?? "application/octet-stream",
        body: captured.body,
      });
    });
    const settingsLoaded = page.waitForResponse((res) =>
      res.url().endsWith("/api/settings"),
    );
    await page.goto("http://gcw.local/", { waitUntil: "domcontentloaded" });
    await settingsLoaded;
    return page;
  }

  it("shows the notice only while the Tower is selected", async () => {
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    const page = await openDashboard();

    try {
      const notice = page.locator("#lisnarPotionNotice");
      assert.equal(await notice.isVisible(), false);

      await page.locator("#workflowSelect").selectOption("extinction");
      assert.equal(await notice.isVisible(), true);
      assert.match(
        await notice.innerText(),
        /só funcionam a Poção de HP e a Poção de MP de Lisnar \(itens de drop\)/,
      );

      await page.locator("#workflowSelect").selectOption("berkas");
      assert.equal(await notice.isVisible(), false);
    } finally {
      await page.close();
    }
  });

  it("shows the configured HP and MP keys and follows changes", async () => {
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    const page = await openDashboard();

    try {
      const notice = page.locator("#lisnarPotionNotice");
      await page.locator("#workflowSelect").selectOption("extinction");
      assert.match(await notice.innerText(), /teclas Q \(HP\) e W \(MP\)/);

      await page.locator('[data-keybind="hpKey"]').click();
      await page.keyboard.press("KeyA");
      await page.locator('[data-keybind="mpKey"]').click();
      await page.keyboard.press("Digit2");
      assert.match(await notice.innerText(), /teclas A \(HP\) e 2 \(MP\)/);

      await page.locator("#resetKeybindingsBtn").click();
      assert.match(await notice.innerText(), /teclas Q \(HP\) e W \(MP\)/);
    } finally {
      await page.close();
    }
  });

  it("restores the notice from saved UserSettings without blocking the run", async () => {
    await updateUserSettings(
      {
        tutorialSeen: true,
        workflow: WorkflowName.Extinction,
        keybindings: {
          left: "ArrowLeft",
          right: "ArrowRight",
          up: "ArrowUp",
          down: "ArrowDown",
          hpKey: "KeyZ",
          hpEnabled: true,
          mpKey: "KeyX",
          mpEnabled: false,
        },
      },
      tempDataDir,
    );
    startedWorkflows.length = 0;
    const page = await openDashboard();

    try {
      const notice = page.locator("#lisnarPotionNotice");
      await notice.waitFor({ state: "visible" });
      assert.match(await notice.innerText(), /teclas Z \(HP\) e X \(MP\)/);

      const started = page.waitForResponse((res) =>
        res.url().endsWith("/api/start"),
      );
      await page.locator("#startBtn").click();
      assert.equal((await started).status(), 200);
      await page.waitForTimeout(50);
      assert.deepEqual(startedWorkflows, [WorkflowName.Extinction]);
    } finally {
      await page.close();
    }
  });
});
