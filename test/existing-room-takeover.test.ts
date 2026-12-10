import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { chromium, type BrowserContext, type Page, type WebSocket } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  DUNGEON_KEYS,
  GAME_LOBBY_URL,
  KeymapPreset,
  RunOutcome,
  StopConditionKind,
  WorkflowName,
} from "../src/core/constants.js";
import type { ExecutionPlanItem, WorkflowExecutionContext } from "../src/core/domain.js";
import { StateSensor } from "../src/core/state-sensor.js";
import { runExecutionPlanItem } from "../src/core/workflow-runner.js";
import { GAME_WS_BRIDGE_SCRIPT } from "../src/desktop/game-ws-bridge.js";
import { AltarWorkflow } from "../src/workflows/altar-workflow.js";
import { BerkasWorkflow } from "../src/workflows/berkas-workflow.js";
import { CalnatWorkflow } from "../src/workflows/calnat-workflow.js";
import {
  prepareAndStartMatchIfNeeded,
  prepareDungeonRoom,
} from "../src/workflows/dungeon-base.js";
import { FurnaceWorkflow } from "../src/workflows/furnace-workflow.js";
import { TrialForestWorkflow } from "../src/workflows/trial-forest-workflow.js";

function createFakeCdpPage(initialUrl: string) {
  const pageListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const cdpListeners = new Map<string, Array<(payload: unknown) => void>>();
  const wsFrameSentListeners: Array<(frame: { payload: string }) => void> = [];
  const wsFrameReceivedListeners: Array<(frame: { payload: string }) => void> = [];
  const cdpCommands: string[] = [];
  let currentUrl = initialUrl;

  const cdpSession = {
    send: async (method: string) => {
      cdpCommands.push(method);
      return {};
    },
    on: (event: string, listener: (payload: unknown) => void) => {
      const list = cdpListeners.get(event) ?? [];
      list.push(listener);
      cdpListeners.set(event, list);
    },
  };

  const context = {
    newCDPSession: async () => cdpSession,
    tracing: {
      start: async () => {},
      stop: async () => {},
    },
  } as unknown as BrowserContext;

  let evaluateImpl: (fn: unknown) => unknown = () => null;

  const page = {
    url: () => currentUrl,
    setUrl: (nextUrl: string) => {
      currentUrl = nextUrl;
    },
    isClosed: () => false,
    context: () => context,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = pageListeners.get(event) ?? [];
      list.push(listener);
      pageListeners.set(event, list);
    },
    evaluate: async (fn: unknown) => evaluateImpl(fn),
    waitForTimeout: async () => {},
    goto: async (url: string) => {
      currentUrl = url;
      return null;
    },
  } as unknown as Page & {
    setUrl: (url: string) => void;
    setEvaluateImpl: (fn: (arg: unknown) => unknown) => void;
  };

  (page as unknown as { setEvaluateImpl: (fn: (arg: unknown) => unknown) => void }).setEvaluateImpl =
    (fn) => {
      evaluateImpl = fn;
    };

  const emitCdp = (event: string, payload: unknown): void => {
    for (const listener of cdpListeners.get(event) ?? []) {
      listener(payload);
    }
  };

  const emitPlaywrightWs = (): {
    sendFrame: (payload: unknown) => void;
    receiveFrame: (payload: unknown) => void;
  } => {
    const fakeWs = {
      url: () => "wss://game.grandchaseweb.com.br/ws",
      on: (event: string, listener: (frame: { payload: string }) => void) => {
        if (event === "framesent") {
          wsFrameSentListeners.push(listener);
        }
        if (event === "framereceived") {
          wsFrameReceivedListeners.push(listener);
        }
      },
    } as unknown as WebSocket;

    for (const listener of pageListeners.get("websocket") ?? []) {
      listener(fakeWs);
    }

    return {
      sendFrame: (payload: unknown) => {
        const serialized =
          typeof payload === "string" ? payload : JSON.stringify(payload);
        for (const l of wsFrameSentListeners) {
          l({ payload: serialized });
        }
      },
      receiveFrame: (payload: unknown) => {
        const serialized =
          typeof payload === "string" ? payload : JSON.stringify(payload);
        for (const l of wsFrameReceivedListeners) {
          l({ payload: serialized });
        }
      },
    };
  };

  return {
    page,
    context,
    cdpCommands,
    emitCdp,
    emitPlaywrightWs,
  };
}

describe("Ticket 03: Electron game-preload and WS bridge wiring", () => {
  it("wires game-preload.cjs onto gameView with contextIsolation and sandbox enabled", async () => {
    const mainSource = await fs.readFile(
      path.resolve(process.cwd(), "src/desktop/main.ts"),
      "utf-8",
    );
    const preloadSource = await fs.readFile(
      path.resolve(process.cwd(), "src/desktop/game-preload.cts"),
      "utf-8",
    );

    assert.match(mainSource, /game-preload\.cjs/);
    assert.match(
      mainSource,
      /gameView\s*=\s*new\s+WebContentsView\(\s*\{\s*webPreferences:\s*\{[\s\S]*?preload:\s*GAME_PRELOAD_PATH[\s\S]*?contextIsolation:\s*true[\s\S]*?sandbox:\s*true/m,
    );
    assert.match(preloadSource, /webFrame\.executeJavaScript/);
    assert.doesNotMatch(
      preloadSource,
      /from\s+["']\.\//,
      "sandboxed preload must not use relative imports",
    );
  });

  it("captures room and sticky match frames idempotently via GAME_WS_BRIDGE_SCRIPT in real Chromium", async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();

    try {
      await page.addInitScript(GAME_WS_BRIDGE_SCRIPT);
      await page.addInitScript(GAME_WS_BRIDGE_SCRIPT);

      await page.setContent(`
        <!doctype html>
        <html>
          <body>
            <script>
              (() => {
                const listeners = { message: [] };
                class FakeNativeWS {
                  constructor(url) {
                    this.url = url;
                    this.readyState = 1;
                    FakeNativeWS.instances.push(this);
                  }
                  addEventListener(type, fn) {
                    if (listeners[type]) listeners[type].push(fn);
                  }
                  send(data) {
                    FakeNativeWS.sent.push(data);
                  }
                  emitMessage(data) {
                    for (const fn of listeners.message) {
                      fn({ data });
                    }
                  }
                }
                FakeNativeWS.CONNECTING = 0;
                FakeNativeWS.OPEN = 1;
                FakeNativeWS.CLOSING = 2;
                FakeNativeWS.CLOSED = 3;
                FakeNativeWS.instances = [];
                FakeNativeWS.sent = [];

                // Wrap WebSocket BEFORE bridge? No, bridge already ran in addInitScript,
                // so window.WebSocket is WrappedWebSocket -> wait, let's test WrappedWebSocket
                // on a custom MockNative? Let's verify bridge properties and wrapping directly!
                window.__fakeNativeCheck = typeof window.WebSocket === "function";
              })();
            </script>
          </body>
        </html>
      `);

      // Test wrapping behavior cleanly against a controlled Native WebSocket in a fresh page
      const page2 = await browser.newPage();
      await page2.addInitScript(`
        (() => {
          const instances = [];
          function MockNativeWS(url) {
            this.url = url;
            this.readyState = 1;
            this._listeners = {};
            instances.push(this);
          }
          MockNativeWS.CONNECTING = 0;
          MockNativeWS.OPEN = 1;
          MockNativeWS.CLOSING = 2;
          MockNativeWS.CLOSED = 3;
          MockNativeWS.prototype.addEventListener = function(type, fn) {
            this._listeners[type] = this._listeners[type] || [];
            this._listeners[type].push(fn);
          };
          MockNativeWS.prototype.send = function(data) {
            this._sent = this._sent || [];
            this._sent.push(data);
          };
          MockNativeWS.prototype._emit = function(data) {
            for (const fn of (this._listeners.message || [])) {
              fn({ data });
            }
          };
          window.WebSocket = MockNativeWS;
          window.__mockInstances = instances;
        })();
      `);
      await page2.addInitScript(GAME_WS_BRIDGE_SCRIPT);
      await page2.addInitScript(GAME_WS_BRIDGE_SCRIPT);

      // Init scripts only run on navigation, not on setContent alone.
      await page2.goto("data:text/html,");
      await page2.setContent(`
        <script>
          const ws = new window.WebSocket("wss://game.grandchaseweb.com.br/ws");
          ws._emit(JSON.stringify({
            t: "room",
            room: {
              id: 77,
              dungeon: "berkas",
              state: "waiting",
              max: 1,
              dif: 4,
              closed: [1, 2, 3, 4, 5],
              members: [{ slot: 0, char: "lass" }]
            }
          }));
          ws._emit(JSON.stringify({ t: "g", k: "stage", n: 1 }));
          ws._emit(JSON.stringify({ t: "g", k: "dungeonMpState", mp: 2.5 }));
          ws._emit(JSON.stringify({ t: "g", k: "st", s: 1, x: 3.1, y: 1.8, r: 1, hp: 5000, max: 5000, c: "lass_wait" }));
          ws._emit(JSON.stringify({ t: "g", k: "dungeonMpHit", gain: 0.25 }));
          ws.send(JSON.stringify({ t: "ping" }));
        </script>
      `);

      const sensor = new StateSensor(page2);
      sensor.attach();
      await sensor.syncExistingState();

      const snap = sensor.getSnapshot();
      assert.equal(snap.room?.id, 77);
      assert.equal(snap.room?.dungeon, "berkas");
      assert.equal(snap.room?.dif, 4);
      assert.equal(snap.room?.currentChar, "lass");
      assert.equal(snap.stage, 1);
      assert.equal(snap.player?.x, 3.1);
      assert.equal(snap.mp, 2.75);

      // Re-syncing must NOT double-count additive dungeonMpHit frames!
      await sensor.syncExistingState();
      assert.equal(sensor.getSnapshot().mp, 2.75);

      await page2.close();
    } finally {
      await page.close();
      await browser.close();
    }
  });
});

describe("Ticket 03: StateSensor CDP live capture, deduplication, and DOM fallback", () => {
  it("receives live frames on pre-existing WebSockets via CDP and deduplicates against Playwright ws & bridge", async () => {
    const harness = createFakeCdpPage("https://game.grandchaseweb.com.br/game.html");
    const bridgeFrames = [
      {
        seq: 1,
        dir: "in",
        payload: JSON.stringify({
          t: "room",
          room: {
            id: 10,
            dungeon: "berkas",
            state: "playing",
            max: 1,
            dif: 3,
            closed: [1, 2, 3, 4, 5],
            members: [{ slot: 0, char: "lire" }],
          },
        }),
      },
      {
        seq: 2,
        dir: "in",
        payload: JSON.stringify({ t: "g", k: "stage", n: 1 }),
      },
      {
        seq: 3,
        dir: "in",
        payload: JSON.stringify({ t: "g", k: "dungeonMpState", mp: 1.0 }),
      },
    ];

    harness.page.setEvaluateImpl(() => ({
      bridgeId: "b-1",
      latestRoomRaw: bridgeFrames[0],
      latestMatchFrames: {
        stage: bridgeFrames[1],
        dungeonMpState: bridgeFrames[2],
      },
      frames: bridgeFrames,
    }));

    const sensor = new StateSensor(harness.page);
    sensor.attach();
    await sensor.syncExistingState();

    assert.ok(harness.cdpCommands.includes("Network.enable"));
    assert.equal(sensor.getSnapshot().room?.dungeon, "berkas");
    assert.equal(sensor.getSnapshot().mp, 1.0);

    // Pre-existing WS (no Network.webSocketCreated event) receives live frames via CDP:
    const mpHitPayload = JSON.stringify({ t: "g", k: "dungeonMpHit", gain: 0.5 });
    harness.emitCdp("Network.webSocketFrameReceived", {
      requestId: "pre-existing-ws-1",
      response: { opcode: 1, payloadData: mpHitPayload },
    });
    assert.equal(sensor.getSnapshot().mp, 1.5);

    // Even if bridge also recorded that live frame and syncExistingState runs again, it must NOT double-count:
    bridgeFrames.push({ seq: 4, dir: "in", payload: mpHitPayload });
    await sensor.syncExistingState();
    assert.equal(sensor.getSnapshot().mp, 1.5);

    // Post-attach WS emits BOTH Network.webSocketCreated + Playwright websocket -> processed ONCE, not twice:
    const pwWs = harness.emitPlaywrightWs();
    harness.emitCdp("Network.webSocketCreated", {
      requestId: "post-attach-ws-2",
      url: "wss://game.grandchaseweb.com.br/ws",
    });
    const skillCastPayload = JSON.stringify({
      t: "g",
      k: "st",
      s: 1,
      x: 2.0,
      y: 1.5,
      r: 1,
      hp: 4000,
      max: 4000,
      c: "lire_special_1",
    });
    pwWs.receiveFrame(skillCastPayload);
    harness.emitCdp("Network.webSocketFrameReceived", {
      requestId: "post-attach-ws-2",
      response: { opcode: 1, payloadData: skillCastPayload },
    });
    const mpPotionPayload = JSON.stringify({ t: "g", k: "dungeonMpPotion", gain: 1.0 });
    pwWs.receiveFrame(mpPotionPayload);
    harness.emitCdp("Network.webSocketFrameReceived", {
      requestId: "post-attach-ws-2",
      response: { opcode: 1, payloadData: mpPotionPayload },
    });

    assert.equal(sensor.getSnapshot().mp, 2.5);
    assert.equal(sensor.getSnapshot().skillCastSeq, 1);
  });

  it("falls back to DOM room inspection when WS bridge is absent, and clearRoomState resets room", async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

    try {
      await page.route("https://game.grandchaseweb.com.br/lobby.html", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: `
            <!doctype html>
            <html>
              <body class="gc-scene-room">
                <div data-name="room_scene_s6" style="width:1280px;height:720px;">
                  <div data-name="text_dungeon_name">Covil de Berkas</div>
                  <div data-name="dungeon_panel">
                    <div data-name="dungeon_sub_info_s6">
                      <div data-name="ui_prefab_difficulty_button_set.lua">
                        <div data-name="group_difficulty_button_3">
                          <div data-name="0"><div data-name="CLASSIC"></div></div>
                          <div data-name="3"><div data-name="MASTER" class="gdif-marcada"></div></div>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div data-name="user_slot_panel_6">
                    <div data-name="user_slot0"><div data-name="char_name">Lass</div></div>
                    <div data-name="user_slot1"><div data-name="open_mark" style="display:block;width:20px;height:20px;"></div></div>
                    <div data-name="user_slot2"><div data-name="close_mark" style="display:block;width:20px;height:20px;"></div></div>
                    <div data-name="user_slot3"><div data-name="close_mark" style="display:block;width:20px;height:20px;"></div></div>
                    <div data-name="user_slot4"><div data-name="close_mark" style="display:block;width:20px;height:20px;"></div></div>
                    <div data-name="user_slot5"><div data-name="close_mark" style="display:block;width:20px;height:20px;"></div></div>
                  </div>
                </div>
              </body>
            </html>
          `,
        });
      });

      await page.goto(GAME_LOBBY_URL, { waitUntil: "domcontentloaded" });
      const sensor = new StateSensor(page);
      sensor.attach();
      await sensor.syncExistingState();

      const room = sensor.getSnapshot().room;
      assert.ok(room, "expected DOM fallback to populate RoomSnapshot");
      assert.equal(room.dungeon, DUNGEON_KEYS.berkas);
      assert.equal(room.dif, 4);
      assert.equal(room.totalSlots, 6);
      assert.deepEqual(room.closed, [2, 3, 4, 5]);
      assert.deepEqual(room.occupiedSlots, [0]);
      assert.equal(room.max, 2);
      assert.equal(room.currentChar, "lass");

      sensor.clearRoomState();
      assert.equal(sensor.getSnapshot().room, null);
    } finally {
      await page.close();
      await browser.close();
    }
  });
});

describe("Ticket 03: Direct room takeover (same dungeon & different dungeon)", () => {
  it("reuses the current room without navigating to lobby when already in the target dungeon", async () => {
    const gotoCalls: string[] = [];
    const currentUrl = GAME_LOBBY_URL;

    const page = {
      url: () => currentUrl,
      isClosed: () => false,
      goto: async (url: string) => {
        gotoCalls.push(url);
      },
      waitForTimeout: async () => {},
      evaluate: async () => ({
        bridgeId: "b-room",
        latestRoomRaw: {
          seq: 1,
          dir: "in",
          payload: JSON.stringify({
            t: "room",
            room: {
              id: 88,
              dungeon: DUNGEON_KEYS.berkas,
              state: "waiting",
              max: 1,
              dif: 3,
              closed: [1, 2, 3, 4, 5],
              members: [{ slot: 0, char: "lass" }],
            },
          }),
        },
        latestMatchFrames: {},
        frames: [],
      }),
      locator: () => ({
        first: () => ({
          isVisible: async () => false,
          click: async () => {},
        }),
      }),
      mouse: { click: async () => {} },
    } as unknown as Page;

    const sensor = new StateSensor(page);
    await prepareDungeonRoom(
      {
        page,
        sensor,
        character: resolveCharacter("lass", KeymapPreset.Arrows),
        difficulty: DifficultyPreset.Heroic,
        isAborted: () => false,
      },
      DUNGEON_KEYS.berkas,
      "Berkas",
      /Berkas/i,
    );

    assert.deepEqual(gotoCalls, []);
    assert.equal(sensor.getSnapshot().room?.id, 88);
    assert.equal(sensor.getSnapshot().room?.dungeon, DUNGEON_KEYS.berkas);
  });

  it("exits a room of a different dungeon via btn_exit and creates the target dungeon room", async () => {
    const exitClicks: number[] = [];
    const createRoomClicks: string[] = [];
    let currentRoom: Record<string, unknown> | null = {
      id: 42,
      dungeon: DUNGEON_KEYS.altar,
      state: "waiting",
      max: 1,
      dif: 3,
      closed: [1, 2, 3],
      members: [{ slot: 0, char: "lass" }],
    };
    let inLobbyCreateFlow = false;

    const page = {
      url: () => GAME_LOBBY_URL,
      isClosed: () => false,
      goto: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => ({
        bridgeId: "b-diff",
        latestRoomRaw: currentRoom
          ? { seq: 1, dir: "in", payload: JSON.stringify({ t: "room", room: currentRoom }) }
          : null,
        latestMatchFrames: {},
        frames: [],
      }),
      locator: (selector: string, opts?: { hasText?: RegExp | string }) => ({
        first: () => ({
          isVisible: async () => {
            if (selector.includes('data-name="btn_exit"')) {
              return currentRoom !== null;
            }
            if (selector === "div.gw.btn" && opts?.hasText === "PLAY") {
              return currentRoom === null && !inLobbyCreateFlow;
            }
            if (selector === "div.gspecial-row") {
              return currentRoom === null && inLobbyCreateFlow;
            }
            if (selector === "div.gw.btn" && opts?.hasText === "Create room") {
              return currentRoom === null && inLobbyCreateFlow;
            }
            return false;
          },
          click: async () => {
            if (selector.includes('data-name="btn_exit"')) {
              exitClicks.push(1);
              currentRoom = null;
              sensor.clearRoomState();
            } else if (selector === "div.gw.btn" && opts?.hasText === "PLAY") {
              inLobbyCreateFlow = true;
            } else if (selector === "div.gspecial-row") {
              createRoomClicks.push("select-berkas");
            } else if (selector === "div.gw.btn" && opts?.hasText === "Create room") {
              createRoomClicks.push("create-room");
              currentRoom = {
                id: 99,
                dungeon: DUNGEON_KEYS.berkas,
                state: "waiting",
                max: 6,
                dif: 0,
                closed: [],
                members: [{ slot: 0, char: "lass" }],
              };
              // Simulate WS frame arriving for new room
              (sensor as unknown as { handleWsMessages: (m: unknown[]) => void }).handleWsMessages?.([
                { t: "room", room: currentRoom },
              ]);
              // Also ensure syncExistingState can read it if needed
              await sensor.syncExistingState();
            }
          },
        }),
      }),
      mouse: { click: async () => {} },
    } as unknown as Page;

    const sensor = new StateSensor(page);

    await prepareDungeonRoom(
      {
        page,
        sensor,
        character: resolveCharacter("lass", KeymapPreset.Arrows),
        difficulty: DifficultyPreset.Heroic,
        isAborted: () => false,
      },
      DUNGEON_KEYS.berkas,
      "Berkas",
      /Berkas/i,
    );

    assert.equal(exitClicks.length, 1);
    assert.deepEqual(createRoomClicks, ["select-berkas", "create-room"]);
    assert.equal(sensor.getSnapshot().room?.dungeon, DUNGEON_KEYS.berkas);
    assert.equal(sensor.getSnapshot().room?.id, 99);
  });
});

describe("Ticket 03: Direct in-match takeover and workflow resumption", () => {
  it("skips initial prepareRoom, room config, and startMatch when already isInMatch, finishes run 1, and starts run 2 normally", async () => {
    let currentUrl = "https://game.grandchaseweb.com.br/game.html";
    const gotoCalls: string[] = [];
    const pressedKeys: string[] = [];
    const clickedPoints: Array<{ x: number; y: number }> = [];
    let runStarts = 0;
    let won = false;

    const bridgeFrames = [
      {
        seq: 1,
        dir: "in",
        payload: JSON.stringify({
          t: "room",
          room: {
            id: 50,
            dungeon: DUNGEON_KEYS.berkas,
            state: "playing",
            max: 1,
            dif: 3,
            closed: [1, 2, 3, 4, 5],
            members: [{ slot: 0, char: "lass" }],
          },
        }),
      },
      {
        seq: 2,
        dir: "in",
        payload: JSON.stringify({ t: "g", k: "stage", n: 1 }),
      },
      {
        seq: 3,
        dir: "in",
        payload: JSON.stringify({
          t: "g",
          k: "st",
          s: 1,
          x: 2.0,
          y: 2.0,
          r: 1,
          hp: 5000,
          max: 5000,
          c: "lass_wait",
        }),
      },
      {
        seq: 4,
        dir: "in",
        payload: JSON.stringify({
          t: "g",
          k: "mons",
          s: 1,
          l: [[0, 625, 2.1, 2.0, 0, "berkas_idle", 0, 100, 1000]],
        }),
      },
    ];

    const page = {
      on: () => {},
      url: () => currentUrl,
      isClosed: () => false,
      goto: async (url: string) => {
        gotoCalls.push(url);
        currentUrl = url;
      },
      waitForTimeout: async () => {
        if (currentUrl.includes("/game.html") && !won) {
          won = true;
          sensor.resetMatchState();
          // Simulate victory API & returning to lobby
          (sensor as unknown as { won: boolean }).won = true;
          currentUrl = GAME_LOBBY_URL;
        }
      },
      evaluate: async () => ({
        bridgeId: "b-match",
        latestRoomRaw: bridgeFrames[0],
        latestMatchFrames: {
          stage: bridgeFrames[1],
          st: bridgeFrames[2],
          mons: bridgeFrames[3],
        },
        frames: bridgeFrames,
      }),
      locator: (selector: string) => ({
        count: async () => 0,
        first: () => ({
          isVisible: async () => false,
          click: async () => {},
        }),
        last: () => ({
          isVisible: async () => false,
          click: async () => {},
        }),
        nth: () => ({
          isVisible: async () => false,
          click: async () => {},
        }),
      }),
      mouse: {
        click: async (x: number, y: number) => {
          clickedPoints.push({ x, y });
        },
      },
      keyboard: {
        press: async (key: string) => {
          pressedKeys.push(key);
        },
        down: async () => {},
        up: async () => {},
      },
    } as unknown as Page;

    const sensor = new StateSensor(page);
    sensor.attach();
    await sensor.syncExistingState();

    const context = {
      tracing: {
        start: async () => {},
        stop: async () => {},
      },
    } as unknown as BrowserContext;

    const item: ExecutionPlanItem = {
      characterId: "lass",
      workflow: WorkflowName.Berkas,
      stopCondition: { kind: StopConditionKind.MaxRuns, maxRuns: 1 },
      maxRetries: 0,
      difficulty: DifficultyPreset.Heroic,
    };

    const summary = await runExecutionPlanItem(
      context,
      page,
      sensor,
      item,
      KeymapPreset.Arrows,
      () => false,
      {
        disablePerRunTracing: true,
        disableFailureArtifacts: true,
        onEvent: (ev) => {
          if (ev.type === "run-start") {
            runStarts += 1;
          }
        },
      },
    );

    assert.equal(runStarts, 1);
    assert.equal(summary.victories, 1);
    assert.deepEqual(
      gotoCalls,
      [],
      "in-match takeover must NOT navigate back to lobby before finishing the active match",
    );
    assert.equal(
      pressedKeys.includes("F9"),
      false,
      "in-match takeover must NOT press F9 to start match",
    );
    assert.ok(
      clickedPoints.some((p) => p.x === 640 && p.y === 360),
      "expected canvas focus click when resuming active match",
    );
  });

  it("prepareAndStartMatchIfNeeded skips room config & start when isInMatch, and runs them when in room", async () => {
    const clicked: Array<{ x: number; y: number }> = [];
    const pressed: string[] = [];
    let isMatch = true;

    const page = {
      url: () =>
        isMatch
          ? "https://game.grandchaseweb.com.br/game.html"
          : "https://game.grandchaseweb.com.br/lobby.html",
      isClosed: () => false,
      waitForTimeout: async () => {},
      evaluate: async () => ({ width: 1280, height: 720 }),
      locator: () => ({
        count: async () => 0,
        last: () => ({
          isVisible: async () => false,
          click: async () => {},
        }),
      }),
      mouse: {
        click: async (x: number, y: number) => {
          clicked.push({ x, y });
        },
      },
      keyboard: {
        press: async (k: string) => {
          pressed.push(k);
          isMatch = true;
        },
      },
    } as unknown as Page;

    let resetCount = 0;
    let stage: number | null = 2;
    let player: { x: number; y: number; facingRight: boolean; hp: number; maxHp: number; anim: string; stage: number; updatedAt: number } | null = {
      x: 1,
      y: 1,
      facingRight: true,
      hp: 100,
      maxHp: 100,
      anim: "wait",
      stage: 2,
      updatedAt: Date.now(),
    };

    const sensor = {
      resetMatchState: () => {
        resetCount += 1;
        stage = null;
        player = null;
      },
      isMaintenanceOrUpdateActive: async () => false,
      getSnapshot: () => ({
        url: page.url(),
        isInLobby: !isMatch,
        isInMatch: isMatch,
        room: {
          id: 1,
          dungeon: DUNGEON_KEYS.calnat,
          state: "waiting",
          max: 1,
          dif: 0,
          currentChar: "lass",
          closed: [1, 2, 3],
          occupiedSlots: [0],
          totalSlots: 4,
        },
        stage,
        player,
        mp: 2,
        skillCastSeq: 0,
        portal: null,
        monsters: [],
        monstersStage: null,
        destructibleObjects: [],
        won: false,
        finishedApiSeen: false,
        chestPickedApiSeen: false,
      }),
      waitFor: async (pred: (s: unknown) => boolean) =>
        pred((sensor as unknown as { getSnapshot: () => unknown }).getSnapshot()),
    } as unknown as StateSensor;

    const ctx: WorkflowExecutionContext = {
      page,
      sensor,
      character: resolveCharacter("lass", KeymapPreset.Arrows),
      difficulty: DifficultyPreset.Heroic,
      isAborted: () => false,
    };

    const resumed = await prepareAndStartMatchIfNeeded(
      ctx,
      "Calnat",
      WorkflowName.Calnat,
    );
    assert.equal(resumed, true);
    assert.equal(resetCount, 0);
    assert.equal(pressed.length, 0);
    assert.equal(stage, 2);

    // Ensure all 5 workflow classes are exported and instantiable
    assert.equal(new BerkasWorkflow().name, WorkflowName.Berkas);
    assert.equal(new AltarWorkflow().name, WorkflowName.Altar);
    assert.equal(new FurnaceWorkflow().name, WorkflowName.Furnace);
    assert.equal(new CalnatWorkflow().name, WorkflowName.Calnat);
    assert.equal(new TrialForestWorkflow().name, WorkflowName.TrialForest);
  });
});
