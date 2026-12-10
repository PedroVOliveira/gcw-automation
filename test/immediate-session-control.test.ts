import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import type { BrowserContext, Page } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  KeymapPreset,
  RunOutcome,
  StopConditionKind,
  WorkflowName,
} from "../src/core/constants.js";
import type {
  SingleRunResult,
  Workflow,
  WorkflowExecutionContext,
} from "../src/core/domain.js";
import type { GameStateSnapshot, StateSensor } from "../src/core/state-sensor.js";
import {
  runExecutionPlanItem,
  type RunnerProgressEvent,
} from "../src/core/workflow-runner.js";
import {
  createUiApp,
  type AutomationBrowserSession,
  type SessionControlContext,
  type UiApp,
} from "../src/ui/server.js";
import { AltarWorkflow } from "../src/workflows/altar-workflow.js";
import { BerkasWorkflow } from "../src/workflows/berkas-workflow.js";
import { CalnatWorkflow } from "../src/workflows/calnat-workflow.js";
import {
  configureRoomBeforeStart,
  prepareDungeonRoom,
  startMatchFromRoom,
} from "../src/workflows/dungeon-base.js";
import { FurnaceWorkflow } from "../src/workflows/furnace-workflow.js";
import { TrialForestWorkflow } from "../src/workflows/trial-forest-workflow.js";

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

function makeLobbySnapshot(overrides: Partial<GameStateSnapshot> = {}): GameStateSnapshot {
  return {
    url: GAME_LOBBY_URL,
    isInLobby: true,
    isInMatch: false,
    room: null,
    stage: null,
    player: null,
    mp: 0,
    skillCastSeq: 0,
    portal: null,
    monsters: [],
    monstersStage: null,
    destructibleObjects: [],
    won: false,
    finishedApiSeen: false,
    chestPickedApiSeen: false,
    ...overrides,
  };
}

function createFakeSensorFromSnapshot(
  getSnap: () => GameStateSnapshot,
): StateSensor {
  return {
    resetMatchState: () => {},
    getSnapshot: getSnap,
    getLivingMonstersForCurrentStage: () => [],
    getPortalForCurrentStage: () => getSnap().portal,
    syncExistingState: async () => {},
    isMaintenanceOrUpdateActive: async () => false,
    waitFor: async (predicate, timeoutMs, shouldStop, pollMs = 20) => {
      const deadline = Date.now() + Math.min(timeoutMs, 1000);
      while (Date.now() < deadline) {
        if (shouldStop()) {
          return false;
        }
        if (predicate(getSnap())) {
          return true;
        }
        await new Promise((r) => setTimeout(r, Math.min(pollMs, 15)));
      }
      return predicate(getSnap());
    },
  } as unknown as StateSensor;
}

function createFakePageRecorder() {
  const clicks: Array<{ x: number; y: number }> = [];
  const startButtonClicks: number[] = [];
  const pressedKeys: string[] = [];
  const gotoUrls: string[] = [];

  const page = {
    url: () => GAME_LOBBY_URL,
    goto: async (url: string) => {
      gotoUrls.push(url);
      return null;
    },
    waitForTimeout: async (ms: number) => {
      await new Promise((r) => setTimeout(r, Math.min(ms, 10)));
    },
    evaluate: async (fn: unknown) => {
      const src = typeof fn === "function" ? fn.toString() : "";
      if (src.includes("visualViewport")) {
        return { width: 1280, height: 720 };
      }
      return false;
    },
    locator: (selector: string) => ({
      count: async () => (selector === "button.gcover-button" ? 1 : 0),
      nth: () => ({
        boundingBox: async () => ({ x: 900, y: 520, width: 120, height: 48 }),
        click: async () => {
          startButtonClicks.push(1);
        },
        isVisible: async () => false,
      }),
      first: () => ({
        isVisible: async () => false,
        click: async () => {},
      }),
      last: () => ({
        isVisible: async () => false,
        click: async () => {},
      }),
    }),
    mouse: {
      click: async (x: number, y: number) => {
        clicks.push({ x, y });
      },
    },
    keyboard: {
      press: async (key: string) => {
        pressedKeys.push(key);
      },
      up: async () => {},
      down: async () => {},
    },
  } as unknown as Page;

  return { page, clicks, startButtonClicks, pressedKeys, gotoUrls };
}

const BASE_START_BODY = {
  workflow: WorkflowName.Berkas,
  characterId: "lass",
  maxRuns: 3,
  infinite: false,
  retries: 1,
  stopOnFailure: false,
  difficulty: DifficultyPreset.Heroic,
};

describe("Ticket 04: Immediate Pause / Stop / Apply outside match (ADR 0005)", () => {
  it("aborts prepareDungeonRoom and configureRoomBeforeStart immediately on pre-match interruption", async () => {
    const { page, clicks, pressedKeys } = createFakePageRecorder();
    let interrupted = false;

    const sensor = createFakeSensorFromSnapshot(() =>
      makeLobbySnapshot({
        room: null,
      }),
    );

    const ctx: WorkflowExecutionContext = {
      page,
      sensor,
      character: resolveCharacter("lass", KeymapPreset.Arrows),
      difficulty: DifficultyPreset.Heroic,
      isAborted: () => false,
      isPreMatchInterrupted: () => interrupted,
    };

    const prepPromise = prepareDungeonRoom(ctx, "berkas", "Berkas", /Berkas/i);
    await new Promise((r) => setTimeout(r, 30));
    interrupted = true;

    await prepPromise;
    assert.equal(clicks.length, 0);
    assert.equal(pressedKeys.length, 0);

    // configureRoomBeforeStart also returns immediately without selecting difficulty
    const roomSensor = createFakeSensorFromSnapshot(() =>
      makeLobbySnapshot({
        room: {
          id: 1,
          dungeon: "berkas",
          state: "waiting",
          max: 1,
          dif: 0,
          currentChar: "lass",
          closed: [1, 2, 3],
          occupiedSlots: [0],
          totalSlots: 4,
        },
      }),
    );
    await configureRoomBeforeStart(
      {
        ...ctx,
        sensor: roomSensor,
      },
      "Berkas",
      WorkflowName.Berkas,
    );
    assert.equal(clicks.length, 0);
  });

  it("never clicks Start or presses F9 in startMatchFromRoom when pre-match interrupted", async () => {
    const { page, startButtonClicks, pressedKeys } = createFakePageRecorder();
    let interrupted = false;

    const sensor = createFakeSensorFromSnapshot(() =>
      makeLobbySnapshot({
        room: {
          id: 1,
          dungeon: "berkas",
          state: "waiting",
          max: 1,
          dif: 3,
          currentChar: "lass",
          closed: [1, 2, 3],
          occupiedSlots: [0],
          totalSlots: 4,
        },
      }),
    );

    const ctx: WorkflowExecutionContext = {
      page,
      sensor,
      character: resolveCharacter("lass", KeymapPreset.Arrows),
      difficulty: DifficultyPreset.Heroic,
      isAborted: () => false,
      isPreMatchInterrupted: () => interrupted,
    };

    const startPromise = startMatchFromRoom(ctx, "Berkas");
    // Interrupt during the 600ms pre-start settle window
    await new Promise((r) => setTimeout(r, 20));
    interrupted = true;

    const started = await startPromise;
    assert.equal(started, false);
    assert.equal(startButtonClicks.length, 0);
    assert.equal(pressedKeys.length, 0);
  });

  for (const trigger of ["Start click", "F9 press"] as const) {
    it(`does not report pre-match interruption when paused right after the ${trigger}`, async () => {
      const { page, startButtonClicks, pressedKeys } = createFakePageRecorder();
      const isCommandSent = (): boolean =>
        trigger === "Start click"
          ? startButtonClicks.length > 0
          : pressedKeys.length > 0;
      let sentAt: number | null = null;

      const sensor = createFakeSensorFromSnapshot(() => {
        if (sentAt === null && isCommandSent()) {
          sentAt = Date.now();
        }
        const hasEntered = sentAt !== null && Date.now() - sentAt > 100;
        return makeLobbySnapshot(
          hasEntered
            ? {
                isInLobby: false,
                isInMatch: true,
                stage: 0,
                player: {} as NonNullable<GameStateSnapshot["player"]>,
              }
            : {},
        );
      });

      const ctx: WorkflowExecutionContext = {
        page,
        sensor,
        character: resolveCharacter("lass", KeymapPreset.Arrows),
        difficulty: DifficultyPreset.Heroic,
        isAborted: () => false,
        isPreMatchInterrupted: isCommandSent,
      };

      assert.equal(await startMatchFromRoom(ctx, "Berkas"), true);
    });
  }

  it("returns RunOutcome.PreMatchInterrupted across all 5 workflows without starting a match", async () => {
    const workflows: readonly Workflow[] = [
      new BerkasWorkflow(),
      new AltarWorkflow(),
      new FurnaceWorkflow(),
      new CalnatWorkflow(),
      new TrialForestWorkflow(),
    ];

    for (const workflow of workflows) {
      const { page, startButtonClicks, pressedKeys } = createFakePageRecorder();
      const sensor = createFakeSensorFromSnapshot(() =>
        makeLobbySnapshot({
          room: {
            id: 1,
            dungeon: workflow.name,
            state: "waiting",
            max: 1,
            dif: 3,
            currentChar: "lass",
            closed: [1, 2, 3],
            occupiedSlots: [0],
            totalSlots: 4,
          },
        }),
      );

      const result = await workflow.executeRun({
        page,
        sensor,
        character: resolveCharacter("lass", KeymapPreset.Arrows),
        difficulty: DifficultyPreset.Heroic,
        isAborted: () => false,
        isPreMatchInterrupted: () => true,
      });

      assert.equal(
        result.outcome,
        RunOutcome.PreMatchInterrupted,
        `${workflow.name} must return PreMatchInterrupted`,
      );
      assert.equal(startButtonClicks.length, 0);
      assert.equal(pressedKeys.length, 0);
    }
  });

  it("handles PreMatchInterrupted in runExecutionPlanItem without failure artifacts and resumes cleanly", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-prematch-runner-"));
    try {
      const events: RunnerProgressEvent[] = [];
      let interrupted = false;
      let prepareCount = 0;
      let executeCount = 0;
      let boundaryCount = 0;

      const context = {
        tracing: {
          start: async () => {},
          stop: async () => {},
        },
      } as unknown as BrowserContext;
      const { page } = createFakePageRecorder();
      const sensor = createFakeSensorFromSnapshot(() => makeLobbySnapshot());

      const workflow: Workflow = {
        name: WorkflowName.Berkas,
        prepareRoom: async () => {
          prepareCount += 1;
        },
        executeRun: async () => {
          executeCount += 1;
          if (executeCount === 1) {
            interrupted = true;
            return {
              outcome: RunOutcome.PreMatchInterrupted,
              durationMs: 15,
            };
          }
          return {
            outcome: RunOutcome.Victory,
            durationMs: 100,
          };
        },
      };

      const summary = await runExecutionPlanItem(
        context,
        page,
        sensor,
        {
          characterId: "lass",
          workflow: WorkflowName.Berkas,
          stopCondition: { kind: StopConditionKind.MaxRuns, maxRuns: 1 },
          maxRetries: 0,
        },
        KeymapPreset.Arrows,
        () => false,
        {
          workflowOverride: workflow,
          disableFailureArtifacts: true,
          disablePerRunTracing: true,
          isPreMatchInterrupted: () => interrupted,
          onEvent: (ev) => events.push(ev),
          onRunBoundary: async () => {
            boundaryCount += 1;
            interrupted = false;
            return "continue";
          },
        },
      );

      assert.equal(summary.victories, 1);
      assert.equal(summary.defeats, 0);
      assert.equal(summary.failures, 0);
      assert.equal(summary.completedRuns, 1);
      assert.equal(boundaryCount, 2);
      assert.equal(executeCount, 2);
      assert.equal(prepareCount, 2, "Should re-prepare room after resume");
      assert.equal(
        events.some((ev) => ev.type === "run-failure"),
        false,
        "PreMatchInterrupted must not emit run-failure",
      );
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("pauses immediately outside match during prepareRoom without starting a match, then resumes cleanly", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-imm-pause-"));
    let isInMatch = false;
    let startCalled = 0;
    let prepStarted = createDeferred<void>();
    let runStarted = createDeferred<void>();
    let finishRun = createDeferred<SingleRunResult>();
    let prepareCalls = 0;
    let browserClosed = false;

    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: async (_req, control: SessionControlContext) => {
        const { page } = createFakePageRecorder();
        const sensor = createFakeSensorFromSnapshot(() =>
          makeLobbySnapshot({
            isInMatch,
            isInLobby: !isInMatch,
          }),
        );
        const workflowOverride: Workflow = {
          name: WorkflowName.Berkas,
          prepareRoom: async (ctx) => {
            prepareCalls += 1;
            if (prepareCalls === 1) {
              prepStarted.resolve();
              while (!ctx.isAborted() && !ctx.isPreMatchInterrupted?.()) {
                await new Promise((r) => setTimeout(r, 10));
              }
            }
          },
          executeRun: async () => {
            startCalled += 1;
            isInMatch = true;
            runStarted.resolve();
            return finishRun.promise;
          },
        };
        void control;
        return {
          context: {
            tracing: { start: async () => {}, stop: async () => {} },
          } as unknown as BrowserContext,
          page,
          sensor,
          workflowOverride,
          close: async () => {
            browserClosed = true;
          },
        };
      },
    });

    const sse = await openSseStream(app);

    try {
      const startRes = await dispatchRequest(app, "POST", "/api/start", {
        ...BASE_START_BODY,
        maxRuns: 1,
      });
      assert.equal(startRes.status, 200);
      await prepStarted.promise;

      const pauseRes = await dispatchRequest(app, "POST", "/api/pause");
      assert.equal(pauseRes.status, 200);

      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "paused",
      );

      assert.equal(startCalled, 0, "Must NOT start a match when paused in prepareRoom");
      assert.equal(browserClosed, false);
      assert.equal(
        sse.events.some((ev) => ev.kind === "progress" && ev.type === "run-failure"),
        false,
      );

      // Resume without changing config -> re-prepares and starts match
      const resumeRes = await dispatchRequest(app, "POST", "/api/resume");
      assert.equal(resumeRes.status, 200);

      await runStarted.promise;
      assert.equal(startCalled, 1);
      assert.ok(prepareCalls >= 2);

      const afterResume = sse.mark();
      finishRun.resolve({ outcome: RunOutcome.Victory, durationMs: 120 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterResume,
      );
      assert.equal(browserClosed, true);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("stops gracefully immediately outside match during pre-match prep and preserves embedded WebContentsView", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-imm-stop-"));
    let startCalled = 0;
    let disconnectCalled = 0;
    const prepStarted = createDeferred<void>();

    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: async () => {
        const { page } = createFakePageRecorder();
        const sensor = createFakeSensorFromSnapshot(() => makeLobbySnapshot());
        const workflowOverride: Workflow = {
          name: WorkflowName.Berkas,
          prepareRoom: async (ctx) => {
            prepStarted.resolve();
            while (!ctx.isAborted() && !ctx.isPreMatchInterrupted?.()) {
              await new Promise((r) => setTimeout(r, 10));
            }
          },
          executeRun: async () => {
            startCalled += 1;
            return { outcome: RunOutcome.Victory, durationMs: 100 };
          },
        };
        return {
          context: {
            tracing: { start: async () => {}, stop: async () => {} },
          } as unknown as BrowserContext,
          page,
          sensor,
          isEmbedded: true,
          workflowOverride,
          close: async () => {
            disconnectCalled += 1;
          },
        };
      },
    });

    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", BASE_START_BODY);
      await prepStarted.promise;

      const afterStart = sse.mark();
      const stopRes = await dispatchRequest(app, "POST", "/api/stop");
      assert.equal(stopRes.status, 200);

      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterStart,
      );

      assert.equal(startCalled, 0, "Graceful stop outside match must never start a match");
      assert.equal(disconnectCalled, 1);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("applies new config immediately outside match without starting a match with the stale config", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-imm-apply-"));
    const startedTargets: Array<{
      workflow: WorkflowName;
      characterId: string;
      difficulty: DifficultyPreset;
    }> = [];
    const prepTargets: Array<{
      workflow: WorkflowName;
      characterId: string;
      difficulty: DifficultyPreset;
    }> = [];
    const firstStartWait = createDeferred<void>();
    const secondRunStarted = createDeferred<void>();
    const finishSecondRun = createDeferred<SingleRunResult>();
    const gotoUrls: string[] = [];

    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: async (): Promise<AutomationBrowserSession> => {
        const { page } = createFakePageRecorder();
        (page as unknown as { goto: (url: string) => Promise<null> }).goto = async (
          url: string,
        ) => {
          gotoUrls.push(url);
          return null;
        };
        const sensor = createFakeSensorFromSnapshot(() =>
          makeLobbySnapshot({
            room: {
              id: 1,
              dungeon: "berkas",
              state: "waiting",
              max: 1,
              dif: 3,
              currentChar: "lass",
              closed: [1, 2, 3],
              occupiedSlots: [0],
              totalSlots: 4,
            },
          }),
        );

        const makeWorkflow = (wf: WorkflowName): Workflow => ({
          name: wf,
          prepareRoom: async (ctx) => {
            prepTargets.push({
              workflow: wf,
              characterId: ctx.character.id,
              difficulty: ctx.difficulty,
            });
          },
          executeRun: async (ctx) => {
            if (wf === WorkflowName.Berkas) {
              firstStartWait.resolve();
              while (!ctx.isAborted() && !ctx.isPreMatchInterrupted?.()) {
                await new Promise((r) => setTimeout(r, 10));
              }
              if (ctx.isPreMatchInterrupted?.()) {
                return {
                  outcome: RunOutcome.PreMatchInterrupted,
                  durationMs: 10,
                };
              }
            }
            startedTargets.push({
              workflow: wf,
              characterId: ctx.character.id,
              difficulty: ctx.difficulty,
            });
            secondRunStarted.resolve();
            return finishSecondRun.promise;
          },
        });

        return {
          context: {
            tracing: { start: async () => {}, stop: async () => {} },
          } as unknown as BrowserContext,
          page,
          sensor,
          resolveWorkflowOverride: makeWorkflow,
          close: async () => {},
        };
      },
    });

    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...BASE_START_BODY,
        workflow: WorkflowName.Berkas,
        characterId: "lass",
        difficulty: DifficultyPreset.Heroic,
        maxRuns: 1,
      });

      await firstStartWait.promise;

      const applyRes = await dispatchRequest(app, "POST", "/api/apply-config", {
        ...BASE_START_BODY,
        workflow: WorkflowName.Altar,
        characterId: "elesis",
        difficulty: DifficultyPreset.Master,
        maxRuns: 1,
      });
      assert.equal(applyRes.status, 200);

      await secondRunStarted.promise;
      assert.deepEqual(startedTargets, [
        {
          workflow: WorkflowName.Altar,
          characterId: "elesis",
          difficulty: DifficultyPreset.Master,
        },
      ]);
      assert.deepEqual(gotoUrls, [GAME_LOBBY_URL]);
      assert.equal(prepTargets.at(-1)?.workflow, WorkflowName.Altar);

      const afterSwap = sse.mark();
      finishSecondRun.resolve({ outcome: RunOutcome.Victory, durationMs: 100 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterSwap,
      );
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("still waits for run boundary when sensor.getSnapshot().isInMatch is true", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-inmatch-boundary-"));
    let isInMatch = false;
    let runNumber = 0;
    const run1Entered = createDeferred<void>();
    const run1Gate = createDeferred<SingleRunResult>();
    const run2Entered = createDeferred<void>();
    const run2Gate = createDeferred<SingleRunResult>();
    let run1AbortedDuringMatch = false;

    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: async () => {
        const { page } = createFakePageRecorder();
        const sensor = createFakeSensorFromSnapshot(() =>
          makeLobbySnapshot({
            isInMatch,
            isInLobby: !isInMatch,
          }),
        );
        const workflowOverride: Workflow = {
          name: WorkflowName.Berkas,
          prepareRoom: async () => {},
          executeRun: async (ctx) => {
            runNumber += 1;
            isInMatch = true;
            if (runNumber === 1) {
              run1Entered.resolve();
              const res = await run1Gate.promise;
              run1AbortedDuringMatch = ctx.isAborted();
              isInMatch = false;
              return res;
            }
            run2Entered.resolve();
            const res = await run2Gate.promise;
            isInMatch = false;
            return res;
          },
        };
        return {
          context: {
            tracing: { start: async () => {}, stop: async () => {} },
          } as unknown as BrowserContext,
          page,
          sensor,
          workflowOverride,
          close: async () => {},
        };
      },
    });

    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...BASE_START_BODY,
        maxRuns: 3,
      });

      await run1Entered.promise;

      // Pause while isInMatch === true -> must enter "pausing", NOT abort run 1
      await dispatchRequest(app, "POST", "/api/pause");
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "pausing",
      );

      run1Gate.resolve({ outcome: RunOutcome.Victory, durationMs: 150 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "paused",
      );
      assert.equal(run1AbortedDuringMatch, false);
      assert.equal(runNumber, 1);

      // Resume into run 2, then request graceful stop while isInMatch === true
      await dispatchRequest(app, "POST", "/api/resume");
      await run2Entered.promise;

      await dispatchRequest(app, "POST", "/api/stop");
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "stopping",
      );

      const afterStop = sse.mark();
      run2Gate.resolve({ outcome: RunOutcome.Victory, durationMs: 150 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterStop,
      );
      assert.equal(runNumber, 2);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("pauses outside match, accepts apply-config while paused, and runs with new config on resume", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-pause-apply-"));
    const prepStarted = createDeferred<void>();
    const newRunStarted = createDeferred<void>();
    const finishNewRun = createDeferred<SingleRunResult>();
    const executedTargets: Array<{ workflow: WorkflowName; characterId: string }> = [];

    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: async () => {
        const { page } = createFakePageRecorder();
        const sensor = createFakeSensorFromSnapshot(() => makeLobbySnapshot());
        const makeWorkflow = (wf: WorkflowName): Workflow => ({
          name: wf,
          prepareRoom: async (ctx) => {
            if (wf === WorkflowName.Berkas) {
              prepStarted.resolve();
              while (!ctx.isAborted() && !ctx.isPreMatchInterrupted?.()) {
                await new Promise((r) => setTimeout(r, 10));
              }
            }
          },
          executeRun: async (ctx) => {
            executedTargets.push({ workflow: wf, characterId: ctx.character.id });
            newRunStarted.resolve();
            return finishNewRun.promise;
          },
        });
        return {
          context: {
            tracing: { start: async () => {}, stop: async () => {} },
          } as unknown as BrowserContext,
          page,
          sensor,
          resolveWorkflowOverride: makeWorkflow,
          close: async () => {},
        };
      },
    });

    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", BASE_START_BODY);
      await prepStarted.promise;

      await dispatchRequest(app, "POST", "/api/pause");
      await sse.waitForEvent((ev) => ev.kind === "status" && ev.mode === "paused");
      assert.equal(executedTargets.length, 0);

      const applyRes = await dispatchRequest(app, "POST", "/api/apply-config", {
        ...BASE_START_BODY,
        workflow: WorkflowName.Furnace,
        characterId: "arme",
        maxRuns: 1,
      });
      assert.equal(applyRes.status, 200);
      assert.equal(executedTargets.length, 0);

      await dispatchRequest(app, "POST", "/api/resume");
      await newRunStarted.promise;
      assert.deepEqual(executedTargets, [
        { workflow: WorkflowName.Furnace, characterId: "arme" },
      ]);

      const afterResume = sse.mark();
      finishNewRun.resolve({ outcome: RunOutcome.Victory, durationMs: 100 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterResume,
      );
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not skip prepareRoom when only maxRuns changes outside match during initial prep", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-maxruns-prep-"));
    let prepCount = 0;
    const firstPrepStarted = createDeferred<void>();
    const runStarted = createDeferred<void>();
    const finishRun = createDeferred<SingleRunResult>();

    const app = createUiApp({
      dataDir,
      isPackaged: true,
      createSession: async () => {
        const { page } = createFakePageRecorder();
        const sensor = createFakeSensorFromSnapshot(() => makeLobbySnapshot());
        const workflowOverride: Workflow = {
          name: WorkflowName.Berkas,
          prepareRoom: async (ctx) => {
            prepCount += 1;
            if (prepCount === 1) {
              firstPrepStarted.resolve();
              while (!ctx.isAborted() && !ctx.isPreMatchInterrupted?.()) {
                await new Promise((r) => setTimeout(r, 10));
              }
            }
          },
          executeRun: async () => {
            runStarted.resolve();
            return finishRun.promise;
          },
        };
        return {
          context: {
            tracing: { start: async () => {}, stop: async () => {} },
          } as unknown as BrowserContext,
          page,
          sensor,
          workflowOverride,
          close: async () => {},
        };
      },
    });

    const sse = await openSseStream(app);

    try {
      await dispatchRequest(app, "POST", "/api/start", {
        ...BASE_START_BODY,
        maxRuns: 3,
      });
      await firstPrepStarted.promise;

      await dispatchRequest(app, "POST", "/api/apply-config", {
        ...BASE_START_BODY,
        maxRuns: 1,
      });

      await runStarted.promise;
      assert.equal(prepCount, 2, "Must re-run prepareRoom since run 1 never completed");

      const afterApply = sse.mark();
      finishRun.resolve({ outcome: RunOutcome.Victory, durationMs: 100 });
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        afterApply,
      );
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
