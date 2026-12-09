import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { BrowserContext, Page } from "playwright";
import type { ExecutionPlanItem, Workflow } from "../src/core/domain.js";
import type { StateSensor } from "../src/core/state-sensor.js";
import type { RunnerProgressEvent } from "../src/core/workflow-runner.js";

let tempDataDir = "";
let artifactsDir = "";

describe("Packaged mode vs Dev mode (Ticket 03)", () => {
  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-packaged-test-"));
    artifactsDir = path.join(tempDataDir, "artifacts");
    process.env.GCW_DATA_DIR = tempDataDir;
  });

  after(async () => {
    delete process.env.GCW_PACKAGED;
    delete process.env.GCW_DATA_DIR;
    if (tempDataDir) {
      await fs.rm(tempDataDir, { recursive: true, force: true });
    }
  });

  it("exposes dev mode config and dev routes when GCW_PACKAGED is not set", async () => {
    delete process.env.GCW_PACKAGED;

    const fixtureDir = path.join(artifactsDir, "berkas-lass-run1-2026-01-01");
    await fs.mkdir(fixtureDir, { recursive: true });
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await fs.writeFile(path.join(fixtureDir, "failure.png"), fakePng);

    let recordCalled = false;
    const { startUiServer } = await import("../src/ui/server.js");
    const server = await startUiServer(0, {
      onStartRecording: async () => {
        recordCalled = true;
      },
    });

    try {
      const configRes = await fetch(`${server.url}/api/config`);
      assert.equal(configRes.status, 200);
      const configBody = (await configRes.json()) as { isDevMode: boolean };
      assert.equal(configBody.isDevMode, true);

      const diagRes = await fetch(`${server.url}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diagBody = (await diagRes.json()) as {
        artifacts: { name: string; hasScreenshot: boolean }[];
      };
      assert.ok(
        diagBody.artifacts.some(
          (a) => a.name === "berkas-lass-run1-2026-01-01" && a.hasScreenshot,
        ),
      );

      const imgRes = await fetch(
        `${server.url}/api/artifact-image?dir=berkas-lass-run1-2026-01-01`,
      );
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get("content-type"), "image/png");
      const imgBytes = Buffer.from(await imgRes.arrayBuffer());
      assert.deepEqual(imgBytes, fakePng);

      const recRes = await fetch(`${server.url}/api/record`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflow: "berkas", character: "lass" }),
      });
      assert.equal(recRes.status, 200);
      assert.equal(recordCalled, true);
    } finally {
      await server.close();
    }
  });

  it("hides dev mode config and blocks dev-only routes when GCW_PACKAGED=1", async () => {
    process.env.GCW_PACKAGED = "1";

    let recordCalled = false;
    const { startUiServer } = await import("../src/ui/server.js");
    const server = await startUiServer(0, {
      onStartRecording: async () => {
        recordCalled = true;
      },
    });

    try {
      const configRes = await fetch(`${server.url}/api/config`);
      assert.equal(configRes.status, 200);
      const configBody = (await configRes.json()) as { isDevMode: boolean };
      assert.equal(configBody.isDevMode, false);

      const diagRes = await fetch(`${server.url}/api/diagnostics`);
      assert.equal(diagRes.status, 404);

      const imgRes = await fetch(
        `${server.url}/api/artifact-image?dir=berkas-lass-run1-2026-01-01`,
      );
      assert.equal(imgRes.status, 404);

      const recRes = await fetch(`${server.url}/api/record`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflow: "berkas", character: "lass" }),
      });
      assert.equal(recRes.status, 404);
      assert.equal(recordCalled, false);
    } finally {
      await server.close();
      delete process.env.GCW_PACKAGED;
    }
  });

  it("marks the three dev-only blocks in dashboard HTML and wires /api/config", async () => {
    const { startUiServer } = await import("../src/ui/server.js");
    const server = await startUiServer(0);

    try {
      const res = await fetch(`${server.url}/`);
      assert.equal(res.status, 200);
      const html = await res.text();

      assert.match(
        html,
        /id="recordTelemetryRow"[^>]*data-dev-only="true"[^>]*hidden/,
      );
      assert.match(
        html,
        /id="recordActionsRow"[^>]*data-dev-only="true"[^>]*hidden/,
      );
      assert.match(
        html,
        /id="diagnosticsCard"[^>]*data-dev-only="true"[^>]*hidden/,
      );
      assert.ok(html.includes("/api/config"), "Dashboard should fetch /api/config");
    } finally {
      await server.close();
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
