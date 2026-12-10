import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import type { BrowserContext, Page } from "playwright";
import {
  DifficultyPreset,
  RunOutcome,
  WorkflowName,
} from "../src/core/constants.js";
import type { SingleRunResult, Workflow } from "../src/core/domain.js";
import type { StateSensor } from "../src/core/state-sensor.js";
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
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function dispatchRequest(
  app: UiApp,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<CapturedResponse> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const req = Readable.from(
    payload ? [Buffer.from(payload, "utf-8")] : [],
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

interface SseEvent {
  readonly kind: string;
  readonly [key: string]: unknown;
}

async function openSseStream(app: UiApp): Promise<{
  readonly events: SseEvent[];
  readonly mark: () => number;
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
    return new Promise<SseEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for SSE event. Received: ${JSON.stringify(events)}`,
          ),
        );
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
    mark: () => events.length,
    waitForEvent,
    disconnect: () => {
      req.emit("close");
    },
  };
}

interface FakeRunHandle {
  readonly runNumber: number;
  readonly isAborted: () => boolean;
  readonly finish: (result: SingleRunResult) => void;
}

function createFakeSessionHarness() {
  let sessionOpenCount = 0;
  let browserClosed = false;
  let closeCount = 0;
  let startedRuns = 0;
  const runWaiters: Array<(handle: FakeRunHandle) => void> = [];
  const activeRuns: FakeRunHandle[] = [];

  const waitForNextRun = (timeoutMs = 2000): Promise<FakeRunHandle> => {
    const next = activeRuns.shift();
    if (next) {
      return Promise.resolve(next);
    }
    return new Promise<FakeRunHandle>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for next run to start")),
        timeoutMs,
      );
      runWaiters.push((handle) => {
        clearTimeout(timer);
        resolve(handle);
      });
    });
  };

  const createSession = async (
    _request: unknown,
    control: SessionControlContext,
  ): Promise<AutomationBrowserSession> => {
    sessionOpenCount += 1;
    browserClosed = false;

    const workflowOverride: Workflow = {
      name: WorkflowName.Berkas,
      prepareRoom: async () => {},
      executeRun: async (ctx) => {
        startedRuns += 1;
        const runNumber = startedRuns;
        const deferred = createDeferred<SingleRunResult>();
        const unsubscribe = control.onAbort(() => {
          deferred.resolve({
            outcome: RunOutcome.Aborted,
            durationMs: 10,
          });
        });

        const handle: FakeRunHandle = {
          runNumber,
          isAborted: () => ctx.isAborted(),
          finish: (result) => {
            unsubscribe();
            deferred.resolve(result);
          },
        };

        const waiter = runWaiters.shift();
        if (waiter) {
          waiter(handle);
        } else {
          activeRuns.push(handle);
        }

        const result = await deferred.promise;
        unsubscribe();
        return result;
      },
    };

    const context = {
      tracing: {
        start: async () => {},
        stop: async () => {},
      },
    } as unknown as BrowserContext;

    const page = {
      goto: async () => null,
      screenshot: async () => Buffer.from([]),
    } as unknown as Page;

    const sensor = {
      syncExistingState: async () => {},
      getSnapshot: () => ({ isInMatch: false }),
      isMaintenanceOrUpdateActive: async () => false,
    } as unknown as StateSensor;

    return {
      context,
      page,
      sensor,
      workflowOverride,
      close: async () => {
        browserClosed = true;
        closeCount += 1;
      },
    };
  };

  return {
    createSession,
    waitForNextRun,
    getState: () => ({
      sessionOpenCount,
      browserClosed,
      closeCount,
      startedRuns,
    }),
  };
}

const DEFAULT_START_BODY = {
  workflow: WorkflowName.Berkas,
  characterId: "lass",
  maxRuns: 3,
  infinite: false,
  retries: 0,
  stopOnFailure: false,
  difficulty: DifficultyPreset.Heroic,
};

describe("Ticket 04: Run-boundary session control (Stop, Force Stop, Pause/Resume)", () => {
  it("gracefully stops after finishing the current run and closes the browser only afterwards", async () => {
    const harness = createFakeSessionHarness();
    const app = createUiApp({
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      const startRes = await dispatchRequest(
        app,
        "POST",
        "/api/start",
        DEFAULT_START_BODY,
      );
      assert.equal(startRes.status, 200);

      const run1 = await harness.waitForNextRun();
      assert.equal(run1.runNumber, 1);
      assert.equal(harness.getState().browserClosed, false);

      // Request graceful stop during run 1
      const stopRes = await dispatchRequest(app, "POST", "/api/stop");
      assert.equal(stopRes.status, 200);

      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "stopping",
      );

      // Current run must NOT be aborted and browser must remain open
      assert.equal(run1.isAborted(), false);
      assert.equal(harness.getState().browserClosed, false);

      // Finish run 1 cleanly
      const afterStopMark = sse.mark();
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 250 });

      await sse.waitForEvent(
        (ev) => ev.kind === "progress" && ev.type === "run-victory",
        afterStopMark,
      );
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterStopMark,
      );

      // Browser closed after run 1 completed; run 2 never started
      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().closeCount, 1);
      assert.equal(harness.getState().startedRuns, 1);
    } finally {
      sse.disconnect();
      await app.close();
    }
  });

  it("aborts immediately and closes the browser on POST /api/force-stop while stopping", async () => {
    const harness = createFakeSessionHarness();
    const app = createUiApp({
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      const startRes = await dispatchRequest(
        app,
        "POST",
        "/api/start",
        DEFAULT_START_BODY,
      );
      assert.equal(startRes.status, 200);

      const run1 = await harness.waitForNextRun();

      // First click: graceful stop -> stopping
      const stopRes = await dispatchRequest(app, "POST", "/api/stop");
      assert.equal(stopRes.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "stopping",
      );
      assert.equal(run1.isAborted(), false);
      assert.equal(harness.getState().browserClosed, false);

      // Second click: force stop -> immediate abort and browser close
      const afterForceMark = sse.mark();
      const forceRes = await dispatchRequest(app, "POST", "/api/force-stop");
      assert.equal(forceRes.status, 200);

      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterForceMark,
      );

      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().closeCount, 1);
      assert.equal(harness.getState().startedRuns, 1);
      assert.equal(
        sse.events.some(
          (ev) => ev.kind === "progress" && ev.type === "run-victory",
        ),
        false,
        "Force-stopped run should not record a victory",
      );
    } finally {
      sse.disconnect();
      await app.close();
    }
  });

  it("pauses after the current run keeping the browser open, then resumes in the same browser session", async () => {
    const harness = createFakeSessionHarness();
    const app = createUiApp({
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      const startRes = await dispatchRequest(app, "POST", "/api/start", {
        ...DEFAULT_START_BODY,
        maxRuns: 2,
      });
      assert.equal(startRes.status, 200);

      const run1 = await harness.waitForNextRun();

      // Request pause during run 1 -> pausing
      const pauseRes = await dispatchRequest(app, "POST", "/api/pause");
      assert.equal(pauseRes.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "pausing",
      );
      assert.equal(run1.isAborted(), false);

      // Finish run 1 -> transitions to paused without closing browser
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 200 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "paused",
      );

      assert.equal(harness.getState().browserClosed, false);
      assert.equal(harness.getState().sessionOpenCount, 1);
      assert.equal(harness.getState().startedRuns, 1);

      // Resume -> transitions back to running and starts run 2 in same browser
      const resumeRes = await dispatchRequest(app, "POST", "/api/resume");
      assert.equal(resumeRes.status, 200);

      const run2 = await harness.waitForNextRun();
      assert.equal(run2.runNumber, 2);
      assert.equal(harness.getState().sessionOpenCount, 1);
      assert.equal(harness.getState().browserClosed, false);

      // Complete run 2 -> reaches maxRuns and closes browser automatically
      const afterResumeMark = sse.mark();
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 180 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterResumeMark,
      );

      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().closeCount, 1);
      assert.equal(harness.getState().sessionOpenCount, 1);
    } finally {
      sse.disconnect();
      await app.close();
    }
  });

  it("stops immediately and closes the browser when POST /api/stop is called while paused", async () => {
    const harness = createFakeSessionHarness();
    const app = createUiApp({
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...DEFAULT_START_BODY,
        maxRuns: 5,
      });

      const run1 = await harness.waitForNextRun();
      await dispatchRequest(app, "POST", "/api/pause");
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "pausing",
      );

      run1.finish({ outcome: RunOutcome.Victory, durationMs: 150 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "paused",
      );
      assert.equal(harness.getState().browserClosed, false);

      // Stop while paused -> closes browser immediately without starting run 2
      const afterPausedMark = sse.mark();
      const stopRes = await dispatchRequest(app, "POST", "/api/stop");
      assert.equal(stopRes.status, 200);

      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterPausedMark,
      );

      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().closeCount, 1);
      assert.equal(harness.getState().startedRuns, 1);
    } finally {
      sse.disconnect();
      await app.close();
    }
  });

  it("closes the browser automatically and returns to idle when finite maxRuns completes", async () => {
    const harness = createFakeSessionHarness();
    const app = createUiApp({
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...DEFAULT_START_BODY,
        maxRuns: 2,
      });

      const run1 = await harness.waitForNextRun();
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 100 });

      const run2 = await harness.waitForNextRun();
      assert.equal(harness.getState().browserClosed, false);
      const afterRun2Mark = sse.mark();
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 120 });

      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterRun2Mark,
      );

      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().closeCount, 1);
      assert.equal(harness.getState().startedRuns, 2);
    } finally {
      sse.disconnect();
      await app.close();
    }
  });

  it("pauses on the final maxRuns run keeping the browser open, then closes cleanly on resume without new config", async () => {
    const harness = createFakeSessionHarness();
    const app = createUiApp({
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...DEFAULT_START_BODY,
        maxRuns: 1,
      });

      const run1 = await harness.waitForNextRun();

      // Request pause during the final run -> pausing
      const pauseRes = await dispatchRequest(app, "POST", "/api/pause");
      assert.equal(pauseRes.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "pausing",
      );

      // Calling resume while still in pausing must return 409
      const resumeWhilePausing = await dispatchRequest(
        app,
        "POST",
        "/api/resume",
      );
      assert.equal(resumeWhilePausing.status, 409);

      // Finish run 1 (the final run) -> must transition to paused keeping browser open
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 150 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "paused",
      );

      assert.equal(harness.getState().browserClosed, false);
      assert.equal(harness.getState().startedRuns, 1);

      // Resume with no new config -> target already reached, closes cleanly without starting run 2
      const afterPausedMark = sse.mark();
      const resumeRes = await dispatchRequest(app, "POST", "/api/resume");
      assert.equal(resumeRes.status, 200);

      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterPausedMark,
      );

      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().closeCount, 1);
      assert.equal(harness.getState().startedRuns, 1);
    } finally {
      sse.disconnect();
      await app.close();
    }
  });

  it("pauses on the final maxRuns run, applies new config while paused, and runs on resume", async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "gcw-session-final-pause-"),
    );
    const harness = createFakeSessionHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...DEFAULT_START_BODY,
        maxRuns: 1,
      });

      const run1 = await harness.waitForNextRun();

      await dispatchRequest(app, "POST", "/api/pause");
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "pausing",
      );

      run1.finish({ outcome: RunOutcome.Victory, durationMs: 150 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "paused",
      );
      assert.equal(harness.getState().browserClosed, false);

      // Apply new config increasing maxRuns to 2 while paused
      const applyRes = await dispatchRequest(app, "POST", "/api/apply-config", {
        ...DEFAULT_START_BODY,
        maxRuns: 2,
      });
      assert.equal(applyRes.status, 200);
      assert.equal(harness.getState().browserClosed, false);
      assert.equal(harness.getState().startedRuns, 1);

      // Resume -> applies new config and starts run 2 in the same browser
      const resumeRes = await dispatchRequest(app, "POST", "/api/resume");
      assert.equal(resumeRes.status, 200);

      const run2 = await harness.waitForNextRun();
      assert.equal(run2.runNumber, 2);
      assert.equal(harness.getState().sessionOpenCount, 1);
      assert.equal(harness.getState().browserClosed, false);

      const afterRun2Mark = sse.mark();
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 120 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterRun2Mark,
      );

      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().closeCount, 1);
      assert.equal(harness.getState().startedRuns, 2);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid pause/resume transitions with 409", async () => {
    const app = createUiApp({ isPackaged: true });

    try {
      const pauseIdle = await dispatchRequest(app, "POST", "/api/pause");
      assert.equal(pauseIdle.status, 409);

      const resumeIdle = await dispatchRequest(app, "POST", "/api/resume");
      assert.equal(resumeIdle.status, 409);
    } finally {
      await app.close();
    }
  });

  it("exposes Pause/Resume, Force Stop, and all run-boundary status labels in dashboard HTML", async () => {
    const app = createUiApp({ isPackaged: true });

    try {
      const res = await dispatchRequest(app, "GET", "/");
      assert.equal(res.status, 200);
      const html = res.body.toString("utf-8");

      assert.match(html, /id="pauseBtn"/);
      assert.ok(html.includes("Pausar"), "Should include Pausar label");
      assert.ok(html.includes("Retomar"), "Should include Retomar label");
      assert.ok(
        html.includes("Forçar parada agora"),
        "Should include Forçar parada agora label",
      );
      assert.ok(
        html.includes("Parando após esta run..."),
        "Should include stopping status label",
      );
      assert.ok(
        html.includes("Pausando após esta run..."),
        "Should include pausing status label",
      );
      assert.ok(html.includes("Pausado"), "Should include Paused status label");
      assert.ok(html.includes("/api/pause"), "Should call /api/pause");
      assert.ok(html.includes("/api/resume"), "Should call /api/resume");
      assert.ok(html.includes("/api/force-stop"), "Should call /api/force-stop");
    } finally {
      await app.close();
    }
  });
});
