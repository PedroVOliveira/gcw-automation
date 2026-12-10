import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  KeymapPreset,
  RunOutcome,
} from "../src/core/constants.js";
import type { WorkflowExecutionContext } from "../src/core/domain.js";
import type { GameStateSnapshot, StateSensor } from "../src/core/state-sensor.js";
import { AltarWorkflow } from "../src/workflows/altar-workflow.js";
import { prepareDungeonRoom } from "../src/workflows/dungeon-base.js";

function createFakeSensor(
  getSnap: () => GameStateSnapshot,
): StateSensor {
  return {
    syncExistingState: async () => {},
    resetMatchState: () => {},
    getSnapshot: getSnap,
    getLivingMonstersForCurrentStage: () => [],
    getPortalForCurrentStage: () => getSnap().portal,
    isMaintenanceOrUpdateActive: async () => false,
    waitFor: async (predicate, timeoutMs, isAborted, pollMs = 10) => {
      const deadline = Date.now() + Math.min(timeoutMs, 150);
      while (Date.now() < deadline) {
        if (isAborted()) {
          return false;
        }
        if (predicate(getSnap())) {
          return true;
        }
        await new Promise((r) => setTimeout(r, Math.min(pollMs, 10)));
      }
      return predicate(getSnap());
    },
  } as unknown as StateSensor;
}

describe("Altar da Ruina stall & failure recovery (run 26 bug)", () => {
  it("navigates back to lobby in prepareDungeonRoom when recovering from a stuck /game.html match", async () => {
    let currentUrl = "https://game.grandchaseweb.com.br/game.html";
    const gotoCalls: string[] = [];

    const page = {
      url: () => currentUrl,
      goto: async (url: string) => {
        gotoCalls.push(url);
        currentUrl = url;
      },
      waitForTimeout: async () => {},
      locator: () => ({
        first: () => ({
          isVisible: async () => false,
          click: async () => {},
        }),
      }),
      mouse: { click: async () => {} },
      keyboard: { press: async () => {} },
    } as unknown as Page;

    const sensor = createFakeSensor(() => ({
      url: currentUrl,
      isInLobby: currentUrl.includes("/lobby.html"),
      isInMatch: currentUrl.includes("/game.html"),
      // Stale room snapshot cached from before the match started
      room: {
        id: 1,
        dungeon: "ruinaltar",
        state: "waiting",
        max: 1,
        dif: 3,
        currentChar: "lire",
        closed: [1, 2, 3],
        occupiedSlots: [0],
        totalSlots: 4,
      },
      stage: 1,
      player: {
        x: 2.45,
        y: 1.78,
        facingRight: true,
        hp: 4828,
        maxHp: 4828,
        anim: "lire_wait",
        stage: 1,
        updatedAt: Date.now(),
      },
      mp: 3,
      skillCastSeq: 0,
      portal: null,
      monsters: [],
      monstersStage: 1,
      destructibleObjects: [],
      won: false,
      finishedApiSeen: false,
      chestPickedApiSeen: false,
    }));

    const ctx: WorkflowExecutionContext = {
      page,
      sensor,
      character: resolveCharacter("lire", KeymapPreset.Arrows),
      difficulty: DifficultyPreset.Heroic,
      isAborted: () => false,
    };

    await prepareDungeonRoom(ctx, "ruinaltar", "Altar da Ruina", /Altar/i);

    assert.deepEqual(
      gotoCalls,
      [GAME_LOBBY_URL],
      "prepareDungeonRoom must navigate back to lobby when still stuck on /game.html",
    );
    assert.equal(currentUrl, GAME_LOBBY_URL);
  });

  it("jumps over ledge/blocker in AltarWorkflow when horizontal progress toward portal stalls at portal height", async () => {
    const keysDown: string[] = [];
    let won = false;
    let playerX = 2.45;
    let playerY = 1.78;
    let ticks = 0;

    const page = {
      url: () =>
        won
          ? "https://game.grandchaseweb.com.br/lobby.html"
          : "https://game.grandchaseweb.com.br/game.html",
      waitForTimeout: async () => {
        ticks += 1;
        // Abort safety net so the test fails fast if the bot never jumps
        if (ticks > 80) {
          aborted = true;
        }
      },
      locator: () => ({
        count: async () => 0,
        last: () => ({
          isVisible: async () => false,
          click: async () => {},
        }),
      }),
      evaluate: async () => false,
      mouse: { click: async () => {} },
      keyboard: {
        press: async () => {},
        down: async (key: string) => {
          keysDown.push(key);
          // Once the bot jumps (ArrowUp) while stalled at the portal ledge, simulate crossing into portal & winning
          if (key === "ArrowUp") {
            playerX = 2.75;
            playerY = 1.8;
            won = true;
          }
        },
        up: async () => {},
      },
    } as unknown as Page;

    let aborted = false;
    const sensor = createFakeSensor(() => ({
      url: page.url(),
      isInLobby: won,
      isInMatch: !won,
      room: {
        id: 1,
        dungeon: "ruinaltar",
        state: "waiting",
        max: 1,
        dif: 3,
        currentChar: "lire",
        closed: [1, 2, 3],
        occupiedSlots: [0],
        totalSlots: 4,
      },
      stage: 1,
      player: {
        x: playerX,
        y: playerY,
        facingRight: true,
        hp: 4828,
        maxHp: 4828,
        anim: "lire_wait",
        stage: 1,
        updatedAt: Date.now(),
      },
      mp: 3,
      skillCastSeq: 0,
      portal: { x: 2.75, y: 1.795, gate: true, stage: 1 },
      monsters: [],
      monstersStage: 1,
      destructibleObjects: [],
      won,
      finishedApiSeen: won,
      chestPickedApiSeen: won,
    }));

    const workflow = new AltarWorkflow();
    const ctx: WorkflowExecutionContext = {
      page,
      sensor,
      character: resolveCharacter("lire", KeymapPreset.Arrows),
      difficulty: DifficultyPreset.Heroic,
      isAborted: () => aborted,
    };

    const result = await workflow.executeRun(ctx);

    assert.ok(
      keysDown.includes("ArrowUp"),
      `Expected AltarWorkflow to jump (ArrowUp) when stalled at portal ledge, got keys: ${keysDown.join(", ")}`,
    );
    assert.equal(result.outcome, RunOutcome.Victory);
  });
});
