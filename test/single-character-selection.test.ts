import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { parseRunWorkflowCliArgs } from "../src/cli/args.js";
import { loadExecutionItems } from "../src/cli/run-workflow.js";
import {
  DifficultyPreset,
  KeymapPreset,
  StopConditionKind,
  WorkflowName,
} from "../src/core/constants.js";
import type { ExecutionPlan, ExecutionPlanItem } from "../src/core/domain.js";
import { updateUserSettings } from "../src/core/user-settings.js";
import {
  createUiApp,
  type UiApp,
  type UiAutomationRequest,
} from "../src/ui/server.js";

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

describe("Ticket 02: Single Character selection in dashboard", () => {
  let app: UiApp;
  let browser: Browser;
  let tempDataDir: string;
  const executedRequests: UiAutomationRequest[] = [];

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-single-char-"));
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    app = createUiApp({
      dataDir: tempDataDir,
      runAutomation: async (request) => {
        executedRequests.push(request);
      },
    });
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await app.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  it("enforces exclusive single Character selection and single-selection label in the dashboard UI", async () => {
    executedRequests.length = 0;
    const page = await browser.newPage();

    try {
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

      await page.goto("http://gcw.local/", { waitUntil: "domcontentloaded" });

      const labelText = await page
        .locator("#characterChipsLabel")
        .textContent();
      assert.ok(labelText, "Expected character selection label to exist");
      assert.doesNotMatch(
        labelText.toLowerCase(),
        /personagens|fila|m[úu]ltiplos/,
        `Label should reflect single Character selection, got: ${labelText}`,
      );

      const chips = page.locator("#charChips .chip");
      const chipCount = await chips.count();
      assert.ok(chipCount >= 2, "Expected multiple Character chips to be rendered");

      // Initially exactly one Character is selected (lass)
      const activeChips = page.locator("#charChips .chip.active");
      assert.equal(await activeChips.count(), 1);
      assert.equal(
        await activeChips.first().getAttribute("data-character-id"),
        "lass",
      );
      assert.equal(
        await activeChips.first().getAttribute("aria-checked"),
        "true",
      );

      // Clicking another Character switches selection instead of accumulating
      const elesisChip = page.locator(
        '#charChips .chip[data-character-id="elesis"]',
      );
      await elesisChip.click();

      assert.equal(await activeChips.count(), 1);
      assert.equal(
        await activeChips.first().getAttribute("data-character-id"),
        "elesis",
      );
      assert.equal(await elesisChip.getAttribute("aria-checked"), "true");
      assert.equal(
        await page
          .locator('#charChips .chip[data-character-id="lass"]')
          .getAttribute("aria-checked"),
        "false",
      );

      // Clicking the already-selected Character keeps it selected (never 0 selected)
      await elesisChip.click();
      assert.equal(await activeChips.count(), 1);
      assert.equal(
        await activeChips.first().getAttribute("data-character-id"),
        "elesis",
      );

      // Starting automation executes only the selected Character
      const startResponsePromise = page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/start") && res.request().method() === "POST",
      );
      await page.locator("#startBtn").click();
      const startRes = await startResponsePromise;
      assert.equal(startRes.status(), 200);

      await page.waitForTimeout(50);

      assert.equal(executedRequests.length, 1);
      assert.equal(executedRequests[0]?.characterId, "elesis");
    } finally {
      await page.close();
    }
  });

  it("executes only a single Character on POST /api/start and rejects missing Character", async () => {
    executedRequests.length = 0;

    // Missing character -> 400
    const badRes = await dispatchRequest(
      app,
      "POST",
      "/api/start",
      JSON.stringify({
        workflow: WorkflowName.Berkas,
        maxRuns: 1,
        infinite: false,
        retries: 1,
        stopOnFailure: false,
        difficulty: DifficultyPreset.Heroic,
        keymap: KeymapPreset.Arrows,
      }),
    );
    assert.equal(badRes.status, 400);
    assert.equal(executedRequests.length, 0);

    // Explicit single characterId -> 200 and runs only that Character
    const okRes = await dispatchRequest(
      app,
      "POST",
      "/api/start",
      JSON.stringify({
        workflow: WorkflowName.Altar,
        characterId: "arme",
        maxRuns: 2,
        infinite: false,
        retries: 1,
        stopOnFailure: false,
        difficulty: DifficultyPreset.Heroic,
        keymap: KeymapPreset.Arrows,
      }),
    );
    assert.equal(okRes.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(executedRequests.length, 1);
    assert.equal(executedRequests[0]?.characterId, "arme");
    assert.equal(executedRequests[0]?.workflow, WorkflowName.Altar);

    // Legacy array with multiple characters -> still executes only the first Character
    executedRequests.length = 0;
    const legacyRes = await dispatchRequest(
      app,
      "POST",
      "/api/start",
      JSON.stringify({
        workflow: WorkflowName.Furnace,
        characters: ["lire", "ryan", "ronan"],
        maxRuns: 1,
        infinite: false,
        retries: 0,
        stopOnFailure: false,
        difficulty: DifficultyPreset.Heroic,
        keymap: KeymapPreset.Arrows,
      }),
    );
    assert.equal(legacyRes.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(executedRequests.length, 1);
    assert.equal(executedRequests[0]?.characterId, "lire");
  });

  it("preserves multi-Character ExecutionPlan support in the CLI", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-plan-test-"));
    const planPath = path.join(tmpDir, "plan.json");
    const plan: ExecutionPlan = {
      name: "multi-character-batch",
      items: [
        {
          characterId: "elesis",
          workflow: WorkflowName.Berkas,
          stopCondition: { kind: StopConditionKind.MaxRuns, maxRuns: 1 },
          maxRetries: 1,
          difficulty: DifficultyPreset.Heroic,
        },
        {
          characterId: "lire",
          workflow: WorkflowName.Altar,
          stopCondition: { kind: StopConditionKind.MaxRuns, maxRuns: 2 },
          maxRetries: 1,
          difficulty: DifficultyPreset.Heroic,
        },
        {
          characterId: "lass",
          workflow: WorkflowName.Furnace,
          stopCondition: { kind: StopConditionKind.UntilDepleted },
          maxRetries: 2,
          difficulty: DifficultyPreset.Master,
        },
      ],
    };

    try {
      await fs.writeFile(planPath, JSON.stringify(plan), "utf-8");
      const args = parseRunWorkflowCliArgs(["--plan", planPath]);
      const items: readonly ExecutionPlanItem[] = await loadExecutionItems(args);

      assert.equal(items.length, 3);
      assert.deepEqual(
        items.map((item) => item.characterId),
        ["elesis", "lire", "lass"],
      );
      assert.deepEqual(
        items.map((item) => item.workflow),
        [WorkflowName.Berkas, WorkflowName.Altar, WorkflowName.Furnace],
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
