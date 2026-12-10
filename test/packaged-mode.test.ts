import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";
import type { ExecutionPlanItem, Workflow } from "../src/core/domain.js";
import type { StateSensor } from "../src/core/state-sensor.js";
import type { RunnerProgressEvent } from "../src/core/workflow-runner.js";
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

let tempDataDir = "";
let artifactsDir = "";
let browser: Browser;

describe("Packaged mode vs Dev mode (Ticket 03)", () => {
  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-packaged-test-"));
    artifactsDir = path.join(tempDataDir, "artifacts");
    process.env.GCW_DATA_DIR = tempDataDir;
    const { updateUserSettings } = await import("../src/core/user-settings.js");
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    delete process.env.GCW_PACKAGED;
    delete process.env.GCW_DATA_DIR;
    if (tempDataDir) {
      await fs.rm(tempDataDir, { recursive: true, force: true });
    }
  });

  it("exposes isDevMode: true in GET /api/settings, removes /api/config, and allows dev routes when GCW_PACKAGED is not set", async () => {
    delete process.env.GCW_PACKAGED;

    const fixtureDir = path.join(artifactsDir, "berkas-lass-run1-2026-01-01");
    await fs.mkdir(fixtureDir, { recursive: true });
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await fs.writeFile(path.join(fixtureDir, "failure.png"), fakePng);

    let recordCalled = false;
    const { createUiApp } = await import("../src/ui/server.js");
    const app = createUiApp({
      dataDir: tempDataDir,
      onStartRecording: async () => {
        recordCalled = true;
      },
    });

    try {
      const settingsRes = await dispatchRequest(app, "GET", "/api/settings");
      assert.equal(settingsRes.status, 200);
      const settingsBody = JSON.parse(settingsRes.body.toString("utf-8")) as {
        isDevMode: boolean;
      };
      assert.equal(settingsBody.isDevMode, true);

      const legacyConfigRes = await dispatchRequest(app, "GET", "/api/config");
      assert.equal(legacyConfigRes.status, 404);

      const diagRes = await dispatchRequest(app, "GET", "/api/diagnostics");
      assert.equal(diagRes.status, 200);
      const diagBody = JSON.parse(diagRes.body.toString("utf-8")) as {
        artifacts: { name: string; hasScreenshot: boolean }[];
      };
      assert.ok(
        diagBody.artifacts.some(
          (a) => a.name === "berkas-lass-run1-2026-01-01" && a.hasScreenshot,
        ),
      );

      const imgRes = await dispatchRequest(
        app,
        "GET",
        "/api/artifact-image?dir=berkas-lass-run1-2026-01-01",
      );
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers["content-type"], "image/png");
      assert.deepEqual(imgRes.body, fakePng);

      const recRes = await dispatchRequest(
        app,
        "POST",
        "/api/record",
        JSON.stringify({ workflow: "berkas", character: "lass" }),
      );
      assert.equal(recRes.status, 200);
      assert.equal(recordCalled, true);
    } finally {
      await app.close();
    }
  });

  it("exposes isDevMode: false in GET /api/settings and blocks dev-only routes when GCW_PACKAGED=1", async () => {
    process.env.GCW_PACKAGED = "1";

    let recordCalled = false;
    const { createUiApp } = await import("../src/ui/server.js");
    const app = createUiApp({
      dataDir: tempDataDir,
      onStartRecording: async () => {
        recordCalled = true;
      },
    });

    try {
      const settingsRes = await dispatchRequest(app, "GET", "/api/settings");
      assert.equal(settingsRes.status, 200);
      const settingsBody = JSON.parse(settingsRes.body.toString("utf-8")) as {
        isDevMode: boolean;
      };
      assert.equal(settingsBody.isDevMode, false);

      const legacyConfigRes = await dispatchRequest(app, "GET", "/api/config");
      assert.equal(legacyConfigRes.status, 404);

      const diagRes = await dispatchRequest(app, "GET", "/api/diagnostics");
      assert.equal(diagRes.status, 404);

      const imgRes = await dispatchRequest(
        app,
        "GET",
        "/api/artifact-image?dir=berkas-lass-run1-2026-01-01",
      );
      assert.equal(imgRes.status, 404);

      const recRes = await dispatchRequest(
        app,
        "POST",
        "/api/record",
        JSON.stringify({ workflow: "berkas", character: "lass" }),
      );
      assert.equal(recRes.status, 404);
      assert.equal(recordCalled, false);
    } finally {
      await app.close();
      delete process.env.GCW_PACKAGED;
    }
  });

  it("hides dev-only controls in the browser when isPackaged: true and shows them when isPackaged: false", async () => {
    const { createUiApp } = await import("../src/ui/server.js");

    // 1. Packaged mode -> dev-only controls remain hidden
    const packagedApp = createUiApp({
      dataDir: tempDataDir,
      isPackaged: true,
    });
    const packagedPage = await browser.newPage();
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

      assert.equal(
        await packagedPage.locator("#recordTelemetryRow").isVisible(),
        false,
        "#recordTelemetryRow should be hidden in packaged mode",
      );
      assert.equal(
        await packagedPage.locator("#recordActionsRow").isVisible(),
        false,
        "#recordActionsRow should be hidden in packaged mode",
      );
      await packagedPage.locator("#consoleDrawerToggleBtn").click();
      assert.equal(
        await packagedPage.locator("#diagnosticsTabBtn").isVisible(),
        false,
        "#diagnosticsTabBtn should be hidden in packaged mode",
      );
      assert.equal(
        await packagedPage.locator("#diagnosticsCard").isVisible(),
        false,
        "#diagnosticsCard should be hidden in packaged mode",
      );
    } finally {
      await packagedPage.close();
      await packagedApp.close();
    }

    // 2. Dev mode -> dev-only controls become visible
    const devApp = createUiApp({
      dataDir: tempDataDir,
      isPackaged: false,
    });
    const devPage = await browser.newPage();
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

      assert.equal(
        await devPage.locator("#recordTelemetryRow").isVisible(),
        true,
        "#recordTelemetryRow should be visible in dev mode",
      );
      assert.equal(
        await devPage.locator("#recordActionsRow").isVisible(),
        true,
        "#recordActionsRow should be visible in dev mode",
      );
      await devPage.locator("#consoleDrawerToggleBtn").click();
      assert.equal(
        await devPage.locator("#diagnosticsTabBtn").isVisible(),
        true,
        "#diagnosticsTabBtn should be visible in dev mode",
      );
      await devPage.locator("#diagnosticsTabBtn").click();
      assert.equal(
        await devPage.locator("#diagnosticsCard").isVisible(),
        true,
        "#diagnosticsCard should be visible in dev mode when Diagnostics tab is active",
      );
    } finally {
      await devPage.close();
      await devApp.close();
    }
  });

  it("writes trace.zip and failure.png in dev mode, and disables both when GCW_PACKAGED=1", async () => {
    const {
      DifficultyPreset,
      KeymapPreset,
      RunOutcome,
      StopConditionKind,
      WorkflowName,
    } = await import("../src/core/constants.js");
    const { runExecutionPlanItem } = await import(
      "../src/core/workflow-runner.js"
    );

    const createFakes = () => {
      let tracingStarts = 0;
      let tracingStops = 0;
      let screenshots = 0;

      const context = {
        tracing: {
          start: async () => {
            tracingStarts += 1;
          },
          stop: async (opts?: { path?: string }) => {
            tracingStops += 1;
            if (opts?.path) {
              await fs.writeFile(opts.path, Buffer.from("fake-trace-zip"));
            }
          },
        },
      } as unknown as BrowserContext;

      const page = {
        screenshot: async (opts?: { path?: string }) => {
          screenshots += 1;
          if (opts?.path) {
            await fs.writeFile(opts.path, Buffer.from("fake-failure-png"));
          }
          return Buffer.from("fake-failure-png");
        },
      } as unknown as Page;

      const sensor = {
        syncExistingState: async () => {},
        getSnapshot: () => ({ isInMatch: false }),
        isMaintenanceOrUpdateActive: async () => false,
      } as unknown as StateSensor;

      const failingWorkflow: Workflow = {
        name: WorkflowName.Berkas,
        prepareRoom: async () => {},
        executeRun: async () => ({
          outcome: RunOutcome.Failed,
          durationMs: 120,
          reason: "simulated failure",
        }),
      };

      return {
        context,
        page,
        sensor,
        failingWorkflow,
        getCounts: () => ({ tracingStarts, tracingStops, screenshots }),
      };
    };

    const item: ExecutionPlanItem = {
      characterId: "lass",
      workflow: WorkflowName.Berkas,
      stopCondition: { kind: StopConditionKind.MaxRuns, maxRuns: 1 },
      maxRetries: 0,
      stopOnFailure: true,
      difficulty: DifficultyPreset.Heroic,
    };

    // 1. Dev mode: tracing + failure artifacts enabled
    await fs.rm(artifactsDir, { recursive: true, force: true });
    process.env.GCW_PACKAGED = "0";
    const devFakes = createFakes();
    const devEvents: RunnerProgressEvent[] = [];

    await runExecutionPlanItem(
      devFakes.context,
      devFakes.page,
      devFakes.sensor,
      item,
      KeymapPreset.Arrows,
      () => false,
      {
        workflowOverride: devFakes.failingWorkflow,
        onEvent: (ev) => devEvents.push(ev),
      },
    );

    const devCounts = devFakes.getCounts();
    assert.equal(devCounts.tracingStarts, 1);
    assert.equal(devCounts.tracingStops, 1);
    assert.equal(devCounts.screenshots, 1);

    const devFailureEvent = devEvents.find((e) => e.type === "run-failure");
    assert.ok(devFailureEvent?.artifactDir, "Dev mode should emit artifactDir");
    const devFiles = await fs.readdir(devFailureEvent.artifactDir);
    assert.ok(devFiles.includes("failure.png"));
    assert.ok(devFiles.includes("trace.zip"));

    // 2. Packaged mode: tracing + failure artifacts completely disabled
    await fs.rm(artifactsDir, { recursive: true, force: true });
    process.env.GCW_PACKAGED = "1";
    const pkgFakes = createFakes();
    const pkgEvents: RunnerProgressEvent[] = [];

    await runExecutionPlanItem(
      pkgFakes.context,
      pkgFakes.page,
      pkgFakes.sensor,
      item,
      KeymapPreset.Arrows,
      () => false,
      {
        workflowOverride: pkgFakes.failingWorkflow,
        onEvent: (ev) => pkgEvents.push(ev),
      },
    );

    const pkgCounts = pkgFakes.getCounts();
    assert.equal(pkgCounts.tracingStarts, 0);
    assert.equal(pkgCounts.tracingStops, 0);
    assert.equal(pkgCounts.screenshots, 0);

    const pkgFailureEvent = pkgEvents.find((e) => e.type === "run-failure");
    assert.ok(pkgFailureEvent, "Packaged mode should still emit run-failure");
    assert.equal(pkgFailureEvent.artifactDir, undefined);

    const artifactsExist = await fs
      .access(artifactsDir)
      .then(() => true)
      .catch(() => false);
    assert.equal(
      artifactsExist,
      false,
      "Packaged mode should not create artifacts directory on disk",
    );
  });
});
