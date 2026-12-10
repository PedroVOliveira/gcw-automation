import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  DUNGEON_KEYS,
  GAME_LOBBY_URL,
  KeymapPreset,
  WorkflowName,
} from "../src/core/constants.js";
import type { WorkflowExecutionContext } from "../src/core/domain.js";
import type { StateSensor } from "../src/core/state-sensor.js";
import {
  configureRoomBeforeStart,
  prepareAndStartMatchIfNeeded,
  prepareDungeonRoom,
} from "../src/workflows/dungeon-base.js";

function createHarness(dungeon: string) {
  let interrupted = false;
  const clicks: string[] = [];
  const locator = (selector: string) => {
    const element = {
      isVisible: async () => selector.includes("btn_exit"),
      click: async () => {
        clicks.push(selector);
      },
      getAttribute: async () => null,
      evaluate: async () => false,
    };
    return {
      ...element,
      count: async () => 0,
      first: () => element,
      last: () => element,
      nth: () => element,
      locator: () => ({ first: () => element }),
    };
  };
  const page = {
    url: () => GAME_LOBBY_URL,
    evaluate: async () => null,
    waitForTimeout: async () => {},
    locator,
    // The command arrives right after the first click on the difficulty.
    mouse: {
      click: async () => {
        clicks.push("mouse");
        interrupted = true;
      },
    },
    keyboard: {
      press: async (key: string) => {
        clicks.push(key);
      },
    },
  } as unknown as Page;
  const snapshot = {
    isInLobby: true,
    isInMatch: false,
    won: false,
    finishedApiSeen: false,
    room: {
      id: 1,
      dungeon,
      state: "waiting",
      max: 1,
      dif: 0,
      currentChar: "lass",
      closed: [1, 2, 3, 4, 5],
      occupiedSlots: [0],
      totalSlots: 6,
    },
  };
  const sensor = {
    syncExistingState: async () => {},
    resetMatchState: () => {},
    getSnapshot: () => snapshot,
    waitFor: async () => false,
  } as unknown as StateSensor;
  const ctx: WorkflowExecutionContext = {
    page,
    sensor,
    character: resolveCharacter("lass", KeymapPreset.Arrows),
    difficulty: DifficultyPreset.Heroic,
    isAborted: () => false,
    isPreMatchInterrupted: () => interrupted,
  };
  return {
    ctx,
    clicks,
    interrupt: () => {
      interrupted = true;
    },
  };
}

describe("session commands during takeover and difficulty selection", () => {
  it("stops selecting difficulty without retrying, downgrading or failing", async () => {
    const { ctx, clicks } = createHarness(DUNGEON_KEYS.berkas);

    await configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas);

    assert.deepEqual(clicks, ["mouse"]);
  });

  it("does not start the match once interrupted during room configuration", async () => {
    const { ctx, clicks } = createHarness(DUNGEON_KEYS.berkas);

    const isInMatch = await prepareAndStartMatchIfNeeded(
      ctx,
      "Berkas",
      WorkflowName.Berkas,
    );

    assert.equal(isInMatch, false);
    assert.deepEqual(clicks, ["mouse"]);
  });

  it("does not leave another dungeon's room once interrupted", async () => {
    const { ctx, clicks, interrupt } = createHarness(DUNGEON_KEYS.altar);
    interrupt();

    await prepareDungeonRoom(ctx, DUNGEON_KEYS.berkas, "Berkas", /Berkas/i);

    assert.deepEqual(clicks, []);
  });
});
