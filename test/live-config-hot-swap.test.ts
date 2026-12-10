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
  GAME_LOBBY_URL,
  RunOutcome,
  WorkflowName,
} from "../src/core/constants.js";
import type {
  CombatProfile,
  SingleRunResult,
  Workflow,
} from "../src/core/domain.js";
import type { StateSensor } from "../src/core/state-sensor.js";
import { loadUserSettings } from "../src/core/user-settings.js";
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
  const payload =
    typeof body === "string"
      ? body
      : body !== undefined
        ? JSON.stringify(body)
        : undefined;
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

interface PrepareRoomRecord {
  readonly workflow: WorkflowName;
  readonly characterId: string;
  readonly difficulty: DifficultyPreset;
  readonly combatProfile: CombatProfile;
}

interface FakeRunHandle {
  readonly runNumber: number;
  readonly workflow: WorkflowName;
  readonly characterId: string;
  readonly difficulty: DifficultyPreset;
  readonly combatProfile: CombatProfile;
  readonly isAborted: () => boolean;
  readonly finish: (result: SingleRunResult) => void;
}

function createHotSwapHarness() {
  let sessionOpenCount = 0;
  let browserClosed = false;
  let closeCount = 0;
  let startedRuns = 0;
  const gotoUrls: string[] = [];
  const prepareCalls: PrepareRoomRecord[] = [];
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

  const makeFakeWorkflow = (
    workflowName: WorkflowName,
    control: SessionControlContext,
  ): Workflow => ({
    name: workflowName,
    prepareRoom: async (ctx) => {
      prepareCalls.push({
        workflow: workflowName,
        characterId: ctx.character.id,
        difficulty: ctx.difficulty,
        combatProfile: ctx.character.combatProfile,
      });
    },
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
        workflow: workflowName,
        characterId: ctx.character.id,
        difficulty: ctx.difficulty,
        combatProfile: ctx.character.combatProfile,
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
  });

  const createSession = async (
    _request: unknown,
    control: SessionControlContext,
  ): Promise<AutomationBrowserSession> => {
    sessionOpenCount += 1;
    browserClosed = false;

    const context = {
      tracing: {
        start: async () => {},
        stop: async () => {},
      },
    } as unknown as BrowserContext;

    const page = {
      goto: async (url: string) => {
        gotoUrls.push(url);
        return null;
      },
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
      workflowOverride: makeFakeWorkflow(WorkflowName.Berkas, control),
      resolveWorkflowOverride: (wf: WorkflowName) =>
        makeFakeWorkflow(wf, control),
      close: async () => {
        browserClosed = true;
        closeCount += 1;
      },
    } as AutomationBrowserSession;
  };

  return {
    createSession,
    waitForNextRun,
    getState: () => ({
      sessionOpenCount,
      browserClosed,
      closeCount,
      startedRuns,
      gotoUrls: [...gotoUrls],
      prepareCalls: [...prepareCalls],
    }),
  };
}

async function createTempDataDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "gcw-hotswap-test-"));
}

const BASE_START_BODY = {
  workflow: WorkflowName.Berkas,
  characterId: "lass",
  maxRuns: 3,
  infinite: false,
  retries: 0,
  stopOnFailure: false,
  difficulty: DifficultyPreset.Heroic,
  keybindings: {
    left: "ArrowLeft",
    right: "ArrowRight",
    up: "ArrowUp",
    down: "ArrowDown",
    hpKey: "KeyQ",
    hpEnabled: true,
    mpKey: "KeyW",
    mpEnabled: true,
  },
};

describe("Ticket 05: Live config hot-swap (POST /api/apply-config)", () => {
  it("rejects apply-config with 409 when idle or stopping, and 400 for invalid payloads", async () => {
    const dataDir = await createTempDataDir();
    const harness = createHotSwapHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      // Idle -> 409
      const idleRes = await dispatchRequest(
        app,
        "POST",
        "/api/apply-config",
        BASE_START_BODY,
      );
      assert.equal(idleRes.status, 409);

      // Start a session -> running
      const startRes = await dispatchRequest(
        app,
        "POST",
        "/api/start",
        BASE_START_BODY,
      );
      assert.equal(startRes.status, 200);
      const run1 = await harness.waitForNextRun();

      // Invalid JSON -> 400
      const badJsonRes = await dispatchRequest(
        app,
        "POST",
        "/api/apply-config",
        "{not-json",
      );
      assert.equal(badJsonRes.status, 400);

      // Invalid characterId -> 400
      const badCharRes = await dispatchRequest(app, "POST", "/api/apply-config", {
        ...BASE_START_BODY,
        characterId: "nonexistent-char",
      });
      assert.equal(badCharRes.status, 400);

      // Invalid keybindings -> 400
      const badKeysRes = await dispatchRequest(app, "POST", "/api/apply-config", {
        ...BASE_START_BODY,
        keybindings: {
          ...BASE_START_BODY.keybindings,
          left: "",
        },
      });
      assert.equal(badKeysRes.status, 400);

      // Transition to stopping -> 409
      await dispatchRequest(app, "POST", "/api/stop");
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "stopping",
      );

      const stoppingRes = await dispatchRequest(
        app,
        "POST",
        "/api/apply-config",
        BASE_START_BODY,
      );
      assert.equal(stoppingRes.status, 409);

      // Finish run 1 cleanly
      const afterStopMark = sse.mark();
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 100 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterStopMark,
      );

      // Ensure invalid payloads did not corrupt UserSettings
      const persisted = await loadUserSettings(dataDir);
      assert.equal(persisted.characterId, "lass");
      assert.equal(persisted.keybindings.left, "ArrowLeft");
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("applies new Workflow, Character, difficulty, and Keybindings at the run boundary without closing the browser and resets maxRuns", async () => {
    const dataDir = await createTempDataDir();
    const harness = createHotSwapHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      const startRes = await dispatchRequest(
        app,
        "POST",
        "/api/start",
        BASE_START_BODY,
      );
      assert.equal(startRes.status, 200);

      const run1 = await harness.waitForNextRun();
      assert.equal(run1.workflow, WorkflowName.Berkas);
      assert.equal(run1.characterId, "lass");
      assert.equal(run1.difficulty, DifficultyPreset.Heroic);
      assert.equal(harness.getState().prepareCalls.length, 1);

      // Apply new config while run 1 is still in progress
      const newKeybindings = {
        left: "KeyA",
        right: "KeyD",
        up: "KeyW",
        down: "KeyS",
        hpKey: "Digit1",
        hpEnabled: false,
        mpKey: "Digit2",
        mpEnabled: true,
      };
      const applyRes = await dispatchRequest(app, "POST", "/api/apply-config", {
        workflow: WorkflowName.Altar,
        characterId: "elesis",
        difficulty: DifficultyPreset.Master,
        maxRuns: 2,
        retries: 1,
        infinite: false,
        stopOnFailure: false,
        keybindings: newKeybindings,
      });
      assert.equal(applyRes.status, 200);

      // Must NOT abort run 1 and must NOT close browser
      assert.equal(run1.isAborted(), false);
      assert.equal(harness.getState().browserClosed, false);

      // Persisted immediately in UserSettings
      const persisted = await loadUserSettings(dataDir);
      assert.equal(persisted.workflow, WorkflowName.Altar);
      assert.equal(persisted.characterId, "elesis");
      assert.equal(persisted.difficulty, DifficultyPreset.Master);
      assert.equal(persisted.maxRuns, 2);
      assert.deepEqual(persisted.keybindings, newKeybindings);

      // Complete run 1 -> hot-swap should navigate to lobby, prepareRoom, and start run 1 of 2 for Altar/Elesis
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 200 });

      const run2 = await harness.waitForNextRun();
      assert.equal(run2.workflow, WorkflowName.Altar);
      assert.equal(run2.characterId, "elesis");
      assert.equal(run2.difficulty, DifficultyPreset.Master);
      assert.equal(run2.combatProfile.movement.left, "KeyA");
      assert.equal(run2.combatProfile.movement.right, "KeyD");
      assert.equal(run2.combatProfile.movement.up, "KeyW");
      assert.equal(run2.combatProfile.movement.down, "KeyS");
      assert.equal(run2.combatProfile.hpPotionKey, undefined);
      assert.equal(run2.combatProfile.mpPotionKey, "Digit2");

      // Same browser session, navigated back to lobby, prepared new room
      const stateAfterSwap = harness.getState();
      assert.equal(stateAfterSwap.sessionOpenCount, 1);
      assert.equal(stateAfterSwap.browserClosed, false);
      assert.deepEqual(stateAfterSwap.gotoUrls, [GAME_LOBBY_URL]);
      assert.equal(stateAfterSwap.prepareCalls.length, 2);
      assert.equal(stateAfterSwap.prepareCalls[1]?.workflow, WorkflowName.Altar);
      assert.equal(stateAfterSwap.prepareCalls[1]?.characterId, "elesis");
      assert.equal(
        stateAfterSwap.prepareCalls[1]?.difficulty,
        DifficultyPreset.Master,
      );

      // Finish run 2 (1/2 of new target) -> should run 2/2 because maxRuns reset!
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 180 });
      const run3 = await harness.waitForNextRun();
      assert.equal(run3.workflow, WorkflowName.Altar);
      assert.equal(run3.characterId, "elesis");
      assert.equal(harness.getState().browserClosed, false);

      // Finish run 3 (2/2 of new target) -> completes and closes browser
      const afterRun3Mark = sse.mark();
      run3.finish({ outcome: RunOutcome.Victory, durationMs: 160 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterRun3Mark,
      );

      const finalState = harness.getState();
      assert.equal(finalState.sessionOpenCount, 1);
      assert.equal(finalState.browserClosed, true);
      assert.equal(finalState.closeCount, 1);
      assert.equal(finalState.startedRuns, 3);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("preserves completedRuns when only difficulty or maxRuns changes on the same Workflow and Character", async () => {
    const dataDir = await createTempDataDir();
    const harness = createHotSwapHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...BASE_START_BODY,
        maxRuns: 3,
      });

      // Run 1 of 3 (Heroic)
      const run1 = await harness.waitForNextRun();
      assert.equal(run1.difficulty, DifficultyPreset.Heroic);

      // Change only difficulty to Master (same Workflow & Character, maxRuns still 3)
      const applyDiffRes = await dispatchRequest(
        app,
        "POST",
        "/api/apply-config",
        {
          ...BASE_START_BODY,
          difficulty: DifficultyPreset.Master,
          maxRuns: 3,
        },
      );
      assert.equal(applyDiffRes.status, 200);
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 120 });

      // Run 2 of 3 (Master) -> should have navigated to lobby and prepared room
      const run2 = await harness.waitForNextRun();
      assert.equal(run2.workflow, WorkflowName.Berkas);
      assert.equal(run2.characterId, "lass");
      assert.equal(run2.difficulty, DifficultyPreset.Master);
      assert.equal(harness.getState().gotoUrls.length, 1);
      assert.equal(harness.getState().prepareCalls.length, 2);

      // Now change only maxRuns from 3 to 4 (same Workflow, Character, difficulty, Keybindings)
      const applyMaxRunsRes = await dispatchRequest(
        app,
        "POST",
        "/api/apply-config",
        {
          ...BASE_START_BODY,
          difficulty: DifficultyPreset.Master,
          maxRuns: 4,
        },
      );
      assert.equal(applyMaxRunsRes.status, 200);
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 120 });

      // Run 3 of 4 -> should NOT have navigated to lobby or called prepareRoom again
      const run3 = await harness.waitForNextRun();
      assert.equal(harness.getState().gotoUrls.length, 1);
      assert.equal(harness.getState().prepareCalls.length, 2);
      run3.finish({ outcome: RunOutcome.Victory, durationMs: 120 });

      // Run 4 of 4 -> completes and closes browser (4 total runs, not 6!)
      const run4 = await harness.waitForNextRun();
      const afterRun4Mark = sse.mark();
      run4.finish({ outcome: RunOutcome.Victory, durationMs: 120 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterRun4Mark,
      );

      const finalState = harness.getState();
      assert.equal(finalState.sessionOpenCount, 1);
      assert.equal(finalState.browserClosed, true);
      assert.equal(finalState.startedRuns, 4);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("saves pendingConfig while paused without resuming, then applies it on POST /api/resume in the same browser", async () => {
    const dataDir = await createTempDataDir();
    const harness = createHotSwapHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...BASE_START_BODY,
        maxRuns: 3,
      });

      const run1 = await harness.waitForNextRun();

      // Pause after run 1
      await dispatchRequest(app, "POST", "/api/pause");
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "pausing",
      );
      run1.finish({ outcome: RunOutcome.Victory, durationMs: 150 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "paused",
      );

      assert.equal(harness.getState().browserClosed, false);
      assert.equal(harness.getState().startedRuns, 1);

      // Apply config while paused -> must stay paused, persist UserSettings, and NOT start run 2 yet
      const applyRes = await dispatchRequest(app, "POST", "/api/apply-config", {
        ...BASE_START_BODY,
        workflow: WorkflowName.Furnace,
        characterId: "arme",
        difficulty: DifficultyPreset.Hard,
        maxRuns: 1,
      });
      assert.equal(applyRes.status, 200);
      const applyJson = JSON.parse(applyRes.body.toString("utf-8")) as {
        mode: string;
        pending: boolean;
      };
      assert.equal(applyJson.mode, "paused");
      assert.equal(applyJson.pending, true);

      // Persisted in UserSettings
      const persisted = await loadUserSettings(dataDir);
      assert.equal(persisted.workflow, WorkflowName.Furnace);
      assert.equal(persisted.characterId, "arme");
      assert.equal(persisted.difficulty, DifficultyPreset.Hard);
      assert.equal(persisted.maxRuns, 1);

      // Still paused: no lobby navigation, no second prepareRoom, no run 2
      assert.equal(harness.getState().gotoUrls.length, 0);
      assert.equal(harness.getState().prepareCalls.length, 1);
      assert.equal(harness.getState().startedRuns, 1);
      assert.equal(harness.getState().browserClosed, false);

      // Now click Resume -> transitions to running, navigates to lobby, prepares Furnace/Arme, runs 1/1
      const resumeRes = await dispatchRequest(app, "POST", "/api/resume");
      assert.equal(resumeRes.status, 200);

      const run2 = await harness.waitForNextRun();
      assert.equal(run2.workflow, WorkflowName.Furnace);
      assert.equal(run2.characterId, "arme");
      assert.equal(run2.difficulty, DifficultyPreset.Hard);
      assert.equal(harness.getState().sessionOpenCount, 1);
      assert.deepEqual(harness.getState().gotoUrls, [GAME_LOBBY_URL]);
      assert.equal(harness.getState().prepareCalls.length, 2);

      // Complete run 2 -> reaches new maxRuns (1) and closes browser
      const afterResumeMark = sse.mark();
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 140 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterResumeMark,
      );

      assert.equal(harness.getState().sessionOpenCount, 1);
      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().closeCount, 1);
      assert.equal(harness.getState().startedRuns, 2);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("applies pendingConfig after a failed run when retries remain instead of retrying with stale config", async () => {
    const dataDir = await createTempDataDir();
    const harness = createHotSwapHarness();
    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: harness.createSession,
    });
    const sse = await openSseStream(app);

    try {
      const startRes = await dispatchRequest(app, "POST", "/api/start", {
        ...BASE_START_BODY,
        maxRuns: 2,
        retries: 2,
        stopOnFailure: false,
      });
      assert.equal(startRes.status, 200);

      const run1 = await harness.waitForNextRun();
      assert.equal(run1.workflow, WorkflowName.Berkas);
      assert.equal(run1.characterId, "lass");

      // Queue new config while run 1 is in progress
      const applyRes = await dispatchRequest(app, "POST", "/api/apply-config", {
        ...BASE_START_BODY,
        workflow: WorkflowName.Altar,
        characterId: "elesis",
        difficulty: DifficultyPreset.Master,
        maxRuns: 1,
        retries: 0,
      });
      assert.equal(applyRes.status, 200);

      // Fail run 1 (with retries still remaining) -> should hot-swap instead of retrying stale config
      run1.finish({
        outcome: RunOutcome.Failed,
        durationMs: 120,
        reason: "simulated combat failure",
      });

      const run2 = await harness.waitForNextRun();
      assert.equal(run2.workflow, WorkflowName.Altar);
      assert.equal(run2.characterId, "elesis");
      assert.equal(run2.difficulty, DifficultyPreset.Master);
      assert.equal(harness.getState().sessionOpenCount, 1);
      assert.equal(harness.getState().browserClosed, false);
      assert.deepEqual(harness.getState().gotoUrls, [GAME_LOBBY_URL]);

      const afterRun2Mark = sse.mark();
      run2.finish({ outcome: RunOutcome.Victory, durationMs: 150 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterRun2Mark,
      );

      assert.equal(harness.getState().sessionOpenCount, 1);
      assert.equal(harness.getState().browserClosed, true);
      assert.equal(harness.getState().startedRuns, 2);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("exposes Aplicar alterações button and live hot-swap feedback in dashboard HTML", async () => {
    const app = createUiApp({ isPackaged: true });

    try {
      const res = await dispatchRequest(app, "GET", "/");
      assert.equal(res.status, 200);
      const html = res.body.toString("utf-8");

      assert.match(html, /id="applyConfigBtn"/);
      assert.ok(
        html.includes("Aplicar alterações"),
        "Should include Aplicar alterações button label",
      );
      assert.ok(
        html.includes("/api/apply-config"),
        "Should call /api/apply-config",
      );
      assert.ok(
        html.includes("Alterações agendadas para a próxima run"),
        "Should include scheduled hot-swap feedback for running mode",
      );
      assert.ok(
        html.includes("Alterações salvas — clique em Retomar"),
        "Should include saved-while-paused feedback",
      );
    } finally {
      await app.close();
    }
  });
});
