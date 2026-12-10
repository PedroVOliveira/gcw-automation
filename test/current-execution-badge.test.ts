import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  DifficultyPreset,
  RunOutcome,
  WorkflowName,
} from "../src/core/constants.js";
import type { SingleRunResult, Workflow } from "../src/core/domain.js";
import type { StateSensor } from "../src/core/state-sensor.js";
import { updateUserSettings } from "../src/core/user-settings.js";
import {
  createUiApp,
  type AutomationBrowserSession,
  type SessionControlContext,
  type UiApp,
} from "../src/ui/server.js";

interface CapturedResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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

interface FakeRunHandle {
  readonly workflow: WorkflowName;
  readonly characterId: string;
  readonly finish: (result: SingleRunResult) => void;
}

interface FakePrepareHandle {
  readonly workflow: WorkflowName;
  readonly characterId: string;
  readonly release: () => void;
}

function createBadgeTestHarness() {
  const prepareWaiters: Array<(handle: FakePrepareHandle) => void> = [];
  const pendingPrepares: FakePrepareHandle[] = [];
  const runWaiters: Array<(handle: FakeRunHandle) => void> = [];
  const pendingRuns: FakeRunHandle[] = [];

  const waitForNextPrepare = (timeoutMs = 2000): Promise<FakePrepareHandle> => {
    const existing = pendingPrepares.shift();
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for prepareRoom")),
        timeoutMs,
      );
      prepareWaiters.push((handle) => {
        clearTimeout(timer);
        resolve(handle);
      });
    });
  };

  const waitForNextRun = (timeoutMs = 2000): Promise<FakeRunHandle> => {
    const existing = pendingRuns.shift();
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for executeRun")),
        timeoutMs,
      );
      runWaiters.push((handle) => {
        clearTimeout(timer);
        resolve(handle);
      });
    });
  };

  const makeWorkflow = (workflowName: WorkflowName): Workflow => ({
    name: workflowName,
    prepareRoom: async (ctx) => {
      const deferred = createDeferred<void>();
      const handle: FakePrepareHandle = {
        workflow: workflowName,
        characterId: ctx.character.id,
        release: () => deferred.resolve(),
      };
      const waiter = prepareWaiters.shift();
      if (waiter) {
        waiter(handle);
      } else {
        pendingPrepares.push(handle);
      }
      await deferred.promise;
    },
    executeRun: async (ctx) => {
      const deferred = createDeferred<SingleRunResult>();
      const handle: FakeRunHandle = {
        workflow: workflowName,
        characterId: ctx.character.id,
        finish: (result) => deferred.resolve(result),
      };
      const waiter = runWaiters.shift();
      if (waiter) {
        waiter(handle);
      } else {
        pendingRuns.push(handle);
      }
      return deferred.promise;
    },
  });

  const createSession = async (
    _request: unknown,
    _control: SessionControlContext,
  ): Promise<AutomationBrowserSession> => {
    const fakePage = {
      goto: async () => null,
    } as unknown as Page;
    const fakeContext = {} as BrowserContext;
    const fakeSensor = {
      syncExistingState: async () => {},
      getSnapshot: () => ({ isInMatch: false }),
      isMaintenanceOrUpdateActive: async () => false,
    } as unknown as StateSensor;
    return {
      context: fakeContext,
      page: fakePage,
      sensor: fakeSensor,
      close: async () => {},
      resolveWorkflowOverride: (wf) => makeWorkflow(wf),
    };
  };

  return {
    createSession,
    waitForNextPrepare,
    waitForNextRun,
  };
}

async function mountLiveUiInPage(page: Page, app: UiApp): Promise<() => void> {
  const activeSseRequests = new Set<EventEmitter>();

  await page.exposeFunction("__gcwOpenSse", () => {
    const req = new EventEmitter() as unknown as IncomingMessage;
    req.method = "GET";
    req.url = "/api/events";
    activeSseRequests.add(req);

    const res = {
      writeHead() {
        return this;
      },
      write(chunk: string | Buffer) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : chunk;
        for (const line of text.split("\n")) {
          if (line.startsWith("data: ")) {
            const payload = line.slice(6);
            void page
              .evaluate((raw) => {
                const win = window as unknown as {
                  __gcwDispatchSseData?: (data: string) => void;
                };
                win.__gcwDispatchSseData?.(raw);
              }, payload)
              .catch(() => {});
          }
        }
        return true;
      },
      end() {
        return this;
      },
    } as unknown as ServerResponse;

    void app.handleRequest(req, res);
  });

  await page.exposeFunction("__gcwCloseAllSse", () => {
    for (const req of activeSseRequests) {
      req.emit("close");
    }
    activeSseRequests.clear();
  });

  await page.addInitScript(() => {
    const win = window as unknown as {
      __gcwOpenSse: () => void;
      __gcwCloseAllSse: () => void;
      __gcwDispatchSseData?: (data: string) => void;
    };
    const listeners = new Set<(event: { data: string }) => void>();

    win.__gcwDispatchSseData = (data: string) => {
      for (const listener of listeners) {
        listener({ data });
      }
    };

    class LiveBridgedEventSource {
      onmessage: ((event: { data: string }) => void) | null = null;
      constructor(url: string) {
        if (url === "/api/events") {
          const handler = (event: { data: string }) => {
            this.onmessage?.(event);
          };
          listeners.add(handler);
          win.__gcwOpenSse();
        }
      }
      close() {
        listeners.clear();
        win.__gcwCloseAllSse();
      }
    }

    (window as unknown as { EventSource: unknown }).EventSource =
      LiveBridgedEventSource;
    window.addEventListener("beforeunload", () => {
      listeners.clear();
      win.__gcwCloseAllSse();
    });
  });

  await page.route("http://gcw.local/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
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

  return () => {
    for (const req of activeSseRequests) {
      req.emit("close");
    }
    activeSseRequests.clear();
  };
}

async function assertBadgeTarget(
  page: Page,
  workflow: string,
  characterId: string,
): Promise<void> {
  const expectedText = `${workflow} · ${characterId}`;
  await page.waitForFunction(
    (text) => document.getElementById("statCurrent")?.textContent?.trim() === text,
    expectedText,
  );
  const portrait = page.locator("#statCurrentPortrait");
  assert.equal(await portrait.isVisible(), true);
  assert.equal(
    await portrait.getAttribute("src"),
    `/assets/characters/${characterId}.png`,
  );
  await page.waitForFunction(() => {
    const img = document.getElementById(
      "statCurrentPortrait",
    ) as HTMLImageElement | null;
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
}

async function assertBadgeIdle(page: Page): Promise<void> {
  await page.waitForFunction(
    () => document.getElementById("statCurrent")?.textContent?.trim() === "—",
  );
  const portrait = page.locator("#statCurrentPortrait");
  assert.equal(await portrait.isHidden(), true);
  assert.equal(await portrait.getAttribute("src"), null);
}

interface SseEvent {
  readonly kind: string;
  readonly [key: string]: unknown;
}

async function openSseStream(app: UiApp): Promise<{
  readonly events: SseEvent[];
  readonly waitForEvent: (
    predicate: (event: SseEvent) => boolean,
    fromIndex?: number,
    timeoutMs?: number,
  ) => Promise<SseEvent>;
  readonly disconnect: () => void;
}> {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = "GET";
  req.url = "/api/events";

  const events: SseEvent[] = [];
  const waiters: Array<{
    predicate: (event: SseEvent) => boolean;
    resolve: (event: SseEvent) => void;
  }> = [];

  const res = {
    writeHead() {
      return this;
    },
    write(chunk: string | Buffer) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : chunk;
      for (const line of text.split("\n")) {
        if (line.startsWith("data: ")) {
          const parsed = JSON.parse(line.slice(6)) as SseEvent;
          events.push(parsed);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            const waiter = waiters[i];
            if (waiter && waiter.predicate(parsed)) {
              waiters.splice(i, 1);
              waiter.resolve(parsed);
            }
          }
        }
      }
      return true;
    },
    end() {
      return this;
    },
  } as unknown as ServerResponse;

  await app.handleRequest(req, res);

  const waitForEvent = (
    predicate: (event: SseEvent) => boolean,
    fromIndex = 0,
    timeoutMs = 2000,
  ): Promise<SseEvent> => {
    const existing = events.slice(fromIndex).find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for SSE event: ${JSON.stringify(events)}`));
      }, timeoutMs);
      waiters.push({
        predicate,
        resolve: (event) => {
          clearTimeout(timer);
          resolve(event);
        },
      });
    });
  };

  return {
    events,
    waitForEvent,
    disconnect: () => {
      req.emit("close");
    },
  };
}

describe("Ticket 02: Real-time EXECUÇÃO ATUAL badge sync", () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
  });

  it("shows selected Workflow and Character immediately on Start before run-start, preserves active target while hot-swap is pending, updates immediately on apply before next run-start, hydrates on reconnect, and resets on idle", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-badge-sync-"));
    await updateUserSettings(
      {
        tutorialSeen: true,
        workflow: WorkflowName.Berkas,
        characterId: "lass",
        difficulty: DifficultyPreset.Heroic,
        maxRuns: 2,
      },
      dataDir,
    );

    const harness = createBadgeTestHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const cleanupSse = await mountLiveUiInPage(page, app);

    try {
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await assertBadgeIdle(page);

      // Select Altar + Elesis and click Iniciar Automação
      await page.locator("#workflowSelect").selectOption(WorkflowName.Altar);
      await page.locator('#charChips .chip[data-character-id="elesis"]').click();
      await page.locator("#startBtn").click();

      // Hold inside prepareRoom BEFORE run-start fires
      const prepare1 = await harness.waitForNextPrepare();
      assert.equal(prepare1.workflow, WorkflowName.Altar);
      assert.equal(prepare1.characterId, "elesis");

      // Badge must already show altar · elesis + Elesis portrait before run-start
      await assertBadgeTarget(page, WorkflowName.Altar, "elesis");

      // Let run 1 enter executeRun
      prepare1.release();
      const run1 = await harness.waitForNextRun();
      await assertBadgeTarget(page, WorkflowName.Altar, "elesis");

      // Queue hot-swap to Furnace + Arme while run 1 is still active
      await page.locator("#workflowSelect").selectOption(WorkflowName.Furnace);
      await page.locator('#charChips .chip[data-character-id="arme"]').click();
      const applyResPromise = page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/apply-config") &&
          res.request().method() === "POST",
      );
      await page.locator("#applyConfigBtn").click();
      const applyRes = await applyResPromise;
      assert.equal(applyRes.status(), 200);

      // Wait until UI reflects scheduled hot-swap
      await page.waitForFunction(() =>
        document
          .getElementById("applyConfigHint")
          ?.textContent?.includes("Alterações agendadas"),
      );

      // Must STILL show the active match target (altar · elesis), NOT furnace · arme!
      assert.equal(
        (await page.locator("#statCurrent").textContent())?.trim(),
        "altar · elesis",
      );
      assert.equal(
        await page.locator("#statCurrentPortrait").getAttribute("src"),
        "/assets/characters/elesis.png",
      );

      // Reconnecting SSE while pendingConfig is queued must still hydrate active target (altar · elesis)
      await page.reload({ waitUntil: "networkidle" });
      await assertBadgeTarget(page, WorkflowName.Altar, "elesis");

      // Finish run 1 -> hot-swap applies at boundary BEFORE prepare2 finishes or run-start fires
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 120 });
      const prepare2 = await harness.waitForNextPrepare();
      assert.equal(prepare2.workflow, WorkflowName.Furnace);
      assert.equal(prepare2.characterId, "arme");

      // Badge must immediately update to furnace · arme during room prep (before run-start!)
      await assertBadgeTarget(page, WorkflowName.Furnace, "arme");

      // Reconnect SSE during room preparation -> must hydrate furnace · arme immediately
      await page.reload({ waitUntil: "networkidle" });
      await assertBadgeTarget(page, WorkflowName.Furnace, "arme");

      // Release prepare2 and finish remaining runs of Furnace (maxRuns was 2)
      prepare2.release();
      const run2 = await harness.waitForNextRun();
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 120 });

      const run3 = await harness.waitForNextRun();
      run3.finish({ outcome: RunOutcome.Victory, durationMs: 120 });

      // Session finishes -> returns to idle -> badge resets completely
      await assertBadgeIdle(page);

      // Reload while idle -> badge remains reset
      await page.reload({ waitUntil: "networkidle" });
      await assertBadgeIdle(page);
    } finally {
      cleanupSse();
      await page.close();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps active target when Applying changes while paused, then updates immediately on Retomar before run-start", async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "gcw-badge-paused-"),
    );
    await updateUserSettings(
      {
        tutorialSeen: true,
        workflow: WorkflowName.Berkas,
        characterId: "lass",
        difficulty: DifficultyPreset.Heroic,
        maxRuns: 3,
      },
      dataDir,
    );

    const harness = createBadgeTestHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const cleanupSse = await mountLiveUiInPage(page, app);

    try {
      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });
      await page.locator("#startBtn").click();

      const prepare1 = await harness.waitForNextPrepare();
      await assertBadgeTarget(page, WorkflowName.Berkas, "lass");
      prepare1.release();

      const run1 = await harness.waitForNextRun();

      // Pause after run 1
      await page.locator("#pauseBtn").click();
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 100 });
      await page.waitForFunction(
        () => document.getElementById("statusText")?.textContent?.trim() === "Pausado",
      );
      await assertBadgeTarget(page, WorkflowName.Berkas, "lass");

      // Change to Calnat + Ronan and click Aplicar alterações while paused
      await page.locator("#workflowSelect").selectOption(WorkflowName.Calnat);
      await page.locator('#charChips .chip[data-character-id="ronan"]').click();
      await page.locator("#applyConfigBtn").click();
      await page.waitForFunction(() =>
        document
          .getElementById("applyConfigHint")
          ?.textContent?.includes("Alterações salvas"),
      );

      // Still paused: badge keeps old active target until resumed/applied
      assert.equal(
        (await page.locator("#statCurrent").textContent())?.trim(),
        "berkas · lass",
      );
      assert.equal(
        await page.locator("#statCurrentPortrait").getAttribute("src"),
        "/assets/characters/lass.png",
      );

      // Click Retomar -> transitions immediately and updates badge during prepareRoom
      await page.locator("#pauseBtn").click();
      const prepare2 = await harness.waitForNextPrepare();
      assert.equal(prepare2.workflow, WorkflowName.Calnat);
      assert.equal(prepare2.characterId, "ronan");
      await assertBadgeTarget(page, WorkflowName.Calnat, "ronan");

      // Stop cleanly -> returns to idle -> badge resets
      await page.locator("#stopBtn").click();
      prepare2.release();
      const run2 = await harness.waitForNextRun();
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 100 });
      await assertBadgeIdle(page);
    } finally {
      cleanupSse();
      await page.close();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("emits activeConfig in status and applied config events in the right order across start, pending, apply, and idle", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-badge-sse-"));
    const harness = createBadgeTestHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      // Initial SSE status has activeConfig: null
      assert.deepEqual(sse.events[0], {
        kind: "status",
        mode: "idle",
        activeConfig: null,
      });

      const startBody = {
        workflow: WorkflowName.Berkas,
        characterId: "lass",
        difficulty: DifficultyPreset.Heroic,
        maxRuns: 2,
        retries: 0,
        infinite: false,
        stopOnFailure: false,
      };
      const startRes = await dispatchRequest(
        app,
        "POST",
        "/api/start",
        JSON.stringify(startBody),
      );
      assert.equal(startRes.status, 200);

      // Immediately emits running status with activeConfig and applied config before prepareRoom resolves
      const startStatus = await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "running",
      );
      assert.deepEqual(startStatus.activeConfig, {
        workflow: WorkflowName.Berkas,
        characterId: "lass",
      });

      const startAppliedConfig = await sse.waitForEvent(
        (ev) => ev.kind === "config" && ev.applied === true,
      );
      assert.equal(startAppliedConfig.pending, false);
      assert.equal(
        (startAppliedConfig.config as { workflow: string }).workflow,
        WorkflowName.Berkas,
      );
      assert.equal(
        (startAppliedConfig.config as { characterId: string }).characterId,
        "lass",
      );

      const prepare1 = await harness.waitForNextPrepare();
      prepare1.release();
      const run1 = await harness.waitForNextRun();

      // Queue hot-swap -> emits pending: true, applied: false, while reconnecting SSE still sees activeConfig = berkas/lass
      const markBeforePending = sse.events.length;
      const applyRes = await dispatchRequest(
        app,
        "POST",
        "/api/apply-config",
        JSON.stringify({
          ...startBody,
          workflow: WorkflowName.Altar,
          characterId: "elesis",
          maxRuns: 1,
        }),
      );
      assert.equal(applyRes.status, 200);

      const pendingEv = await sse.waitForEvent(
        (ev) => ev.kind === "config" && ev.pending === true,
        markBeforePending,
      );
      assert.equal(pendingEv.applied, false);

      const reconnectWhilePending = await openSseStream(app);
      assert.deepEqual(reconnectWhilePending.events[0], {
        kind: "status",
        mode: "running",
        activeConfig: {
          workflow: WorkflowName.Berkas,
          characterId: "lass",
        },
      });
      reconnectWhilePending.disconnect();

      // Finish run 1 -> applied: true fires BEFORE prepare2 finishes, and a reconnect right when applied: true arrives already sees altar/elesis
      const markBeforeApply = sse.events.length;
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 100 });
      const appliedEv = await sse.waitForEvent(
        (ev) => ev.kind === "config" && ev.applied === true,
        markBeforeApply,
      );
      assert.equal(appliedEv.pending, false);
      assert.equal(
        (appliedEv.config as { workflow: string }).workflow,
        WorkflowName.Altar,
      );
      assert.equal(
        (appliedEv.config as { characterId: string }).characterId,
        "elesis",
      );

      const reconnectDuringPrepare2 = await openSseStream(app);
      assert.deepEqual(reconnectDuringPrepare2.events[0], {
        kind: "status",
        mode: "running",
        activeConfig: {
          workflow: WorkflowName.Altar,
          characterId: "elesis",
        },
      });
      reconnectDuringPrepare2.disconnect();

      const prepare2 = await harness.waitForNextPrepare();
      prepare2.release();
      const run2 = await harness.waitForNextRun();

      const markBeforeIdle = sse.events.length;
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 100 });
      const idleEv = await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        markBeforeIdle,
      );
      assert.equal(idleEv.activeConfig, null);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
