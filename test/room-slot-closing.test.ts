import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page, WebSocket } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  KeymapPreset,
  ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY,
} from "../src/core/constants.js";
import type { WorkflowExecutionContext } from "../src/core/domain.js";
import {
  StateSensor,
  type GameStateSnapshot,
  type RoomSnapshot,
} from "../src/core/state-sensor.js";
import {
  closeExtraRoomSlots,
  getOpenEmptyRoomSlots,
} from "../src/workflows/dungeon-base.js";

function createFakeWsPage() {
  const wsListeners: Array<(ws: WebSocket) => void> = [];
  const frameReceivedListeners: Array<(frame: { payload: string }) => void> = [];

  const page = {
    url: () => GAME_LOBBY_URL,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === "websocket") {
        wsListeners.push(listener as (ws: WebSocket) => void);
      }
    },
    isClosed: () => false,
    waitForTimeout: async () => {},
  } as unknown as Page;

  const emitWsFrame = (payload: unknown): void => {
    const serialized =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const listener of frameReceivedListeners) {
      listener({ payload: serialized });
    }
  };

  const connectWs = (): void => {
    const fakeWs = {
      on: (event: string, listener: (frame: { payload: string }) => void) => {
        if (event === "framereceived") {
          frameReceivedListeners.push(listener);
        }
      },
    } as unknown as WebSocket;
    for (const listener of wsListeners) {
      listener(fakeWs);
    }
  };

  return { page, connectWs, emitWsFrame };
}

interface RoomHarnessOptions {
  readonly dungeon: string;
  readonly totalSlots: number;
  readonly initialClosed?: readonly number[];
  readonly occupiedSlots?: readonly number[];
  readonly domAvailable?: boolean;
  readonly dropDomClickOnceForSlots?: readonly number[];
  readonly refuseClosingSlots?: readonly number[];
}

function createRoomHarness(options: RoomHarnessOptions) {
  const closed = new Set<number>(options.initialClosed ?? []);
  const occupied = new Set<number>(options.occupiedSlots ?? [0]);
  const droppedOnce = new Set<number>();
  const dropSet = new Set<number>(options.dropDomClickOnceForSlots ?? []);
  const refuseSet = new Set<number>(options.refuseClosingSlots ?? []);
  const domClicks: number[] = [];
  const mouseClicks: Array<{ x: number; y: number }> = [];

  const getRoom = (): RoomSnapshot => ({
    id: 55,
    dungeon: options.dungeon,
    state: "waiting",
    max: options.totalSlots - closed.size,
    dif: 0,
    currentChar: "lire",
    closed: Array.from(closed).sort((a, b) => a - b),
    occupiedSlots: Array.from(occupied).sort((a, b) => a - b),
    totalSlots: options.totalSlots,
  });

  const toggleSlot = (slotIndex: number): void => {
    if (refuseSet.has(slotIndex) || occupied.has(slotIndex)) {
      return;
    }
    if (closed.has(slotIndex)) {
      closed.delete(slotIndex);
    } else {
      closed.add(slotIndex);
    }
  };

  const page = {
    url: () => GAME_LOBBY_URL,
    waitForTimeout: async () => {},
    evaluate: async () => ({ width: 1280, height: 720 }),
    locator: (selector: string) => {
      const panelMatch = /user_slot_panel_(\d+)/.exec(selector);
      const slotMatch = /user_slot(\d+)/.exec(selector);
      const isOpenMark = selector.includes('data-name="open_mark"');
      const panelMatches =
        !panelMatch || Number(panelMatch[1]) === options.totalSlots;
      const slotIndex = slotMatch ? Number(slotMatch[1]) : -1;
      const domEnabled = options.domAvailable ?? true;

      const isSlotOpenAndVisible = (): boolean =>
        domEnabled &&
        isOpenMark &&
        panelMatches &&
        slotIndex >= 0 &&
        slotIndex < options.totalSlots &&
        !closed.has(slotIndex) &&
        !occupied.has(slotIndex);

      return {
        count: async () => (isSlotOpenAndVisible() ? 1 : 0),
        nth: () => ({
          isVisible: async () => isSlotOpenAndVisible(),
          click: async () => {
            domClicks.push(slotIndex);
            if (dropSet.has(slotIndex) && !droppedOnce.has(slotIndex)) {
              droppedOnce.add(slotIndex);
              return;
            }
            toggleSlot(slotIndex);
          },
        }),
      };
    },
    mouse: {
      click: async (x: number, y: number) => {
        mouseClicks.push({ x, y });
        const points =
          ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY[options.totalSlots] ?? {};
        for (const [key, point] of Object.entries(points)) {
          if (Math.abs(point.x - x) < 1 && Math.abs(point.y - y) < 1) {
            toggleSlot(Number(key));
            return;
          }
        }
      },
    },
  } as unknown as Page;

  const getSnapshot = (): GameStateSnapshot => ({
    url: GAME_LOBBY_URL,
    isInLobby: true,
    isInMatch: false,
    room: getRoom(),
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
  });

  const sensor = {
    getSnapshot,
    waitFor: async (
      predicate: (snap: GameStateSnapshot) => boolean,
      _timeoutMs: number,
      isAborted: () => boolean,
    ) => {
      if (isAborted()) {
        return false;
      }
      return predicate(getSnapshot());
    },
  } as unknown as StateSensor;

  const ctx: WorkflowExecutionContext = {
    page,
    sensor,
    character: resolveCharacter("lire", KeymapPreset.Arrows),
    difficulty: DifficultyPreset.Normal,
    runNumber: 1,
    isAborted: () => false,
  };

  return { ctx, getRoom, domClicks, mouseClicks };
}

describe("StateSensor RoomSnapshot slot metadata", () => {
  it("parses closed slots, occupied slots, and dynamic totalSlots for 6-slot Berkas rooms", () => {
    const { page, connectWs, emitWsFrame } = createFakeWsPage();
    const sensor = new StateSensor(page);
    sensor.attach();
    connectWs();

    emitWsFrame({
      t: "room",
      room: {
        id: 55,
        dungeon: "berkas",
        state: "waiting",
        max: 6,
        dif: 0,
        closed: [],
        members: [{ slot: 0, char: "lire" }],
      },
    });

    assert.deepEqual(sensor.getSnapshot().room, {
      id: 55,
      dungeon: "berkas",
      state: "waiting",
      max: 6,
      dif: 0,
      currentChar: "lire",
      closed: [],
      occupiedSlots: [0],
      totalSlots: 6,
    });

    emitWsFrame({
      t: "room",
      room: {
        id: 55,
        dungeon: "berkas",
        state: "waiting",
        max: 3,
        dif: 0,
        closed: [5, 1, 2],
        members: [{ slot: 0, char: "lire" }],
      },
    });

    assert.deepEqual(sensor.getSnapshot().room?.closed, [1, 2, 5]);
    assert.equal(sensor.getSnapshot().room?.totalSlots, 6);
  });

  it("tracks multiple occupied slots in a 4-slot room", () => {
    const { page, connectWs, emitWsFrame } = createFakeWsPage();
    const sensor = new StateSensor(page);
    sensor.attach();
    connectWs();

    emitWsFrame({
      t: "room",
      room: {
        id: 12,
        dungeon: "ruinaltar",
        state: "waiting",
        max: 3,
        dif: 3,
        closed: [3],
        members: [
          { slot: 0, char: "lass" },
          { slot: 2, char: "arme" },
        ],
      },
    });

    const room = sensor.getSnapshot().room;
    assert.ok(room);
    assert.deepEqual(room.closed, [3]);
    assert.deepEqual(room.occupiedSlots, [0, 2]);
    assert.equal(room.totalSlots, 4);
    assert.deepEqual(getOpenEmptyRoomSlots(room), [1]);
  });
});

describe("closeExtraRoomSlots", () => {
  it("closes all 5 extra slots in a 6-slot Berkas room via DOM", async () => {
    const harness = createRoomHarness({
      dungeon: "berkas",
      totalSlots: 6,
    });

    const allClosed = await closeExtraRoomSlots(harness.ctx, "Berkas", {
      confirmTimeoutMs: 20,
      pollIntervalMs: 5,
      retryDelayMs: 0,
    });

    assert.equal(allClosed, true);
    assert.equal(harness.getRoom().max, 1);
    assert.deepEqual(harness.getRoom().closed, [1, 2, 3, 4, 5]);
    assert.deepEqual(harness.domClicks, [1, 2, 3, 4, 5]);
    assert.deepEqual(harness.mouseClicks, []);
  });

  it("closes all 3 extra slots in a 4-slot room and retries dropped clicks without reopening closed slots", async () => {
    const harness = createRoomHarness({
      dungeon: "ruinaltar",
      totalSlots: 4,
      dropDomClickOnceForSlots: [2, 3],
    });

    const allClosed = await closeExtraRoomSlots(harness.ctx, "Altar", {
      confirmTimeoutMs: 20,
      pollIntervalMs: 5,
      retryDelayMs: 0,
    });

    assert.equal(allClosed, true);
    assert.equal(harness.getRoom().max, 1);
    assert.deepEqual(harness.getRoom().closed, [1, 2, 3]);
    // Slot 1 closed on pass 1 and was never clicked again; slots 2 and 3 retried on pass 2.
    assert.deepEqual(harness.domClicks, [1, 2, 3, 2, 3]);
    assert.deepEqual(harness.mouseClicks, []);
  });

  it("falls back to calibrated coordinates per capacity when DOM open_mark is unavailable", async () => {
    const harness = createRoomHarness({
      dungeon: "berkas",
      totalSlots: 6,
      domAvailable: false,
    });

    const allClosed = await closeExtraRoomSlots(harness.ctx, "Berkas", {
      confirmTimeoutMs: 20,
      pollIntervalMs: 5,
      retryDelayMs: 0,
    });

    assert.equal(allClosed, true);
    assert.equal(harness.getRoom().max, 1);
    assert.deepEqual(harness.getRoom().closed, [1, 2, 3, 4, 5]);
    assert.deepEqual(harness.domClicks, []);
    assert.equal(harness.mouseClicks.length, 5);
  });

  it("skips occupied slots and stops once only occupied slots remain open", async () => {
    const harness = createRoomHarness({
      dungeon: "berkas",
      totalSlots: 6,
      occupiedSlots: [0, 2],
    });

    const allClosed = await closeExtraRoomSlots(harness.ctx, "Berkas", {
      confirmTimeoutMs: 20,
      pollIntervalMs: 5,
      retryDelayMs: 0,
    });

    assert.equal(allClosed, true);
    assert.equal(harness.getRoom().max, 2);
    assert.deepEqual(harness.getRoom().closed, [1, 3, 4, 5]);
    assert.equal(harness.domClicks.includes(2), false);
  });

  it("warns and returns false without throwing when a slot refuses to close", async () => {
    const harness = createRoomHarness({
      dungeon: "cathal",
      totalSlots: 4,
      refuseClosingSlots: [3],
    });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    try {
      const allClosed = await closeExtraRoomSlots(harness.ctx, "Calnat", {
        maxPasses: 2,
        confirmTimeoutMs: 20,
        pollIntervalMs: 5,
        retryDelayMs: 0,
      });

      assert.equal(allClosed, false);
      assert.equal(harness.getRoom().max, 2);
      assert.deepEqual(harness.getRoom().closed, [1, 2]);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /ainda restam slots abertos/i);
    } finally {
      console.warn = originalWarn;
    }
  });
});
