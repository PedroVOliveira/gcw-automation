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

const EXPECTED_CHARACTERS = [
  { id: "elesis", label: "Elesis" },
  { id: "lire", label: "Lire" },
  { id: "arme", label: "Arme" },
  { id: "lass", label: "Lass" },
  { id: "ryan", label: "Ryan" },
  { id: "ronan", label: "Ronan" },
] as const;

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

async function routeAppRequests(
  page: Page,
  app: UiApp,
  sseBody: string,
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

describe("Visual Ticket 02: Character select grid and telemetry HUD mini-portrait", () => {
  let app: UiApp;
  let browser: Browser;
  let tempDataDir: string;

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-character-hud-"));
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    app = createUiApp({ dataDir: tempDataDir });
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await app.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  it("renders all 6 Character portraits side by side from /assets/characters/:id.png with captions", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await routeAppRequests(
        page,
        app,
        'data: {"kind":"status","mode":"idle"}\n\n',
      );

      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const chips = page.locator("#charChips .chip");
      assert.equal(await chips.count(), EXPECTED_CHARACTERS.length);

      const tops: number[] = [];
      for (const { id, label } of EXPECTED_CHARACTERS) {
        const chip = page.locator(`#charChips .chip[data-character-id="${id}"]`);
        assert.equal(await chip.count(), 1, `Expected slot for ${id}`);

        const img = chip.locator("img");
        assert.equal(await img.count(), 1, `Expected portrait <img> for ${id}`);
        assert.equal(
          await img.getAttribute("src"),
          `/assets/characters/${id}.png`,
        );

        const loaded = await img.evaluate((el) => {
          const image = el as HTMLImageElement;
          return {
            complete: image.complete,
            naturalWidth: image.naturalWidth,
            naturalHeight: image.naturalHeight,
          };
        });
        assert.equal(loaded.complete, true, `Portrait ${id} should be complete`);
        assert.ok(
          loaded.naturalWidth > 0,
          `Portrait ${id} should load with naturalWidth > 0, got ${loaded.naturalWidth}`,
        );

        const captionText = (await chip.textContent())?.trim() ?? "";
        assert.equal(
          captionText,
          label,
          `Expected caption "${label}" for ${id}, got "${captionText}"`,
        );

        const box = await chip.boundingBox();
        assert.ok(box, `Expected bounding box for ${id}`);
        tops.push(Math.round(box.y));
      }

      // All 6 portraits sit side by side in a single horizontal strip
      const minTop = Math.min(...tops);
      const maxTop = Math.max(...tops);
      assert.ok(
        maxTop - minTop <= 4,
        `Expected all 6 Character slots on a single horizontal strip, got y positions: ${tops.join(", ")}`,
      );
    } finally {
      await page.close();
    }
  });

  it("switches .active, aria-checked, and golden focus frame exclusively when clicking a portrait", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await routeAppRequests(
        page,
        app,
        'data: {"kind":"status","mode":"idle"}\n\n',
      );

      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const activeChips = page.locator("#charChips .chip.active");
      assert.equal(await activeChips.count(), 1);
      assert.equal(
        await activeChips.first().getAttribute("data-character-id"),
        "lass",
      );

      const elesisChip = page.locator(
        '#charChips .chip[data-character-id="elesis"]',
      );
      const lassChip = page.locator(
        '#charChips .chip[data-character-id="lass"]',
      );

      const settingsPutPromise = page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/settings") &&
          res.request().method() === "PUT",
      );
      await elesisChip.click();
      const settingsRes = await settingsPutPromise;
      assert.equal(settingsRes.status(), 200);

      assert.equal(await activeChips.count(), 1);
      assert.equal(
        await activeChips.first().getAttribute("data-character-id"),
        "elesis",
      );
      assert.equal(await elesisChip.getAttribute("aria-checked"), "true");
      assert.equal(await lassChip.getAttribute("aria-checked"), "false");

      // Active focus frame style is visibly distinct from inactive slots
      const [activeStyles, inactiveStyles] = await Promise.all([
        elesisChip.evaluate((el) => {
          const s = getComputedStyle(el);
          return { borderColor: s.borderColor, boxShadow: s.boxShadow };
        }),
        lassChip.evaluate((el) => {
          const s = getComputedStyle(el);
          return { borderColor: s.borderColor, boxShadow: s.boxShadow };
        }),
      ]);
      assert.notEqual(
        activeStyles.boxShadow,
        inactiveStyles.boxShadow,
        "Active Character portrait should display a distinct golden focus frame glow",
      );
      assert.notEqual(
        activeStyles.boxShadow,
        "none",
        "Active Character focus frame should have a visible golden glow",
      );
    } finally {
      await page.close();
    }
  });

  it("displays #statCurrentPortrait in telemetry HUD when SSE progress event arrives", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      // First verify hidden when idle (no progress event yet)
      await routeAppRequests(
        page,
        app,
        'data: {"kind":"status","mode":"idle"}\n\n',
      );
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const portrait = page.locator("#statCurrentPortrait");
      assert.equal(await portrait.count(), 1);
      assert.equal(await portrait.isHidden(), true);

      // Now reload with an SSE progress event for arme on berkas
      await page.unroute("http://gcw.local/**");
      await routeAppRequests(
        page,
        app,
        [
          'data: {"kind":"status","mode":"running"}\n\n',
          'data: {"kind":"progress","type":"run-start","workflow":"berkas","characterId":"arme","runIndex":1,"victories":2,"defeats":0,"failures":0}\n\n',
        ].join(""),
      );
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      await page.waitForFunction(
        () =>
          document.getElementById("statCurrent")?.textContent?.trim() ===
          "berkas · arme",
      );

      assert.equal(await portrait.isVisible(), true);
      assert.equal(
        await portrait.getAttribute("src"),
        "/assets/characters/arme.png",
      );

      await page.waitForFunction(() => {
        const img = document.getElementById(
          "statCurrentPortrait",
        ) as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth > 0);
      });

      const dims = await portrait.evaluate((el) => {
        const img = el as HTMLImageElement;
        return {
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        };
      });
      assert.ok(
        dims.naturalWidth > 0,
        `Expected #statCurrentPortrait to load with naturalWidth > 0, got ${dims.naturalWidth}`,
      );
    } finally {
      await page.close();
    }
  });
});
