import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  KeymapPreset,
  RunOutcome,
} from "../src/core/constants.js";
import type { WorkflowExecutionContext } from "../src/core/domain.js";
import type { StateSensor } from "../src/core/state-sensor.js";
import { AltarWorkflow } from "../src/workflows/altar-workflow.js";

type Platform = readonly [y: number, fromX: number, toX: number];

// Surface heights and spans taken from the game's map.json files.
const STAGE_TWO: readonly Platform[] = [
  [1.289, 0.5, 1.5], [1.289, 3.0, 4.0],
  [0.989, 0, 0.75], [0.989, 1.05, 2.35], [0.989, 2.75, 4.5],
  [0.639, 0, 1.5], [0.639, 1.8, 3.0], [0.639, 3.5, 4.5],
  [0.289, 0, 4.5],
];
const STAGE_THREE: readonly Platform[] = [
  [1.436, 1.95, 4.05],
  [1.286, 0, 1.75], [1.286, 4.25, 6.0],
  [1.136, 2.2, 3.8],
  [0.836, 2.0, 4.0],
  [0.536, 1.9, 4.1],
  [0.236, 1.9, 4.1],
];

// Observed in the game: walk speed, jump height and time to the apex.
const WALK_SPEED = 0.37;
const JUMP_HEIGHT = 0.46;
const APEX_SECONDS = 0.45;
const GRAVITY = (2 * JUMP_HEIGHT) / APEX_SECONDS ** 2;
const STEP_SECONDS = 0.01;
const SIMULATION_LIMIT_SECONDS = 60;

async function reachesPortal(
  stage: number,
  platforms: readonly Platform[],
  start: { x: number; y: number },
  portal: { x: number; y: number },
): Promise<boolean> {
  const character = resolveCharacter("ryan", KeymapPreset.Arrows);
  const { movement } = character.combatProfile;
  const held = new Set<string>();
  let { x, y } = start;
  let verticalSpeed = 0;
  let isGrounded = true;
  let elapsed = 0;
  let secondsOnPortal = 0;

  const isOver = ([, fromX, toX]: Platform): boolean => x >= fromX && x <= toX;

  const advance = (ms: number): void => {
    for (let t = 0; t < ms / 1_000; t += STEP_SECONDS) {
      elapsed += STEP_SECONDS;
      const direction =
        Number(held.has(movement.right)) - Number(held.has(movement.left));
      x += direction * WALK_SPEED * STEP_SECONDS;
      if (isGrounded && !platforms.some((p) => p[0] === y && isOver(p))) {
        isGrounded = false;
      }
      if (!isGrounded) {
        const previousY = y;
        verticalSpeed -= GRAVITY * STEP_SECONDS;
        y += verticalSpeed * STEP_SECONDS;
        // Platforms are one-way: only a falling character lands.
        const landing = platforms.find(
          (p) => verticalSpeed < 0 && previousY >= p[0] && y <= p[0] && isOver(p),
        );
        if (landing) {
          y = landing[0];
          verticalSpeed = 0;
          isGrounded = true;
        }
      }
      const isOnPortal =
        isGrounded && Math.abs(x - portal.x) <= 0.125 && Math.abs(y - portal.y) < 0.1;
      secondsOnPortal = isOnPortal ? secondsOnPortal + STEP_SECONDS : 0;
    }
  };

  const page = {
    url: () => "https://game.grandchaseweb.com.br/game.html",
    evaluate: async () => null,
    waitForTimeout: async (ms: number) => advance(ms),
    mouse: { click: async () => {} },
    keyboard: {
      down: async (key: string) => {
        held.add(key);
        if (key === movement.up && isGrounded) {
          isGrounded = false;
          verticalSpeed = GRAVITY * APEX_SECONDS;
        }
      },
      up: async (key: string) => {
        held.delete(key);
      },
      press: async () => {},
    },
  } as unknown as Page;

  const sensor = {
    getSnapshot: () => ({
      isInMatch: true,
      won: false,
      finishedApiSeen: false,
      stage,
      player: {
        x,
        y,
        facingRight: true,
        hp: 100,
        maxHp: 100,
        anim: isGrounded ? "ryan_wait" : "ryan_jump",
        stage,
        updatedAt: 0,
      },
    }),
    getLivingMonstersForCurrentStage: () => [],
    getPortalForCurrentStage: () => null,
  } as unknown as StateSensor;

  const ctx: WorkflowExecutionContext = {
    page,
    sensor,
    character,
    difficulty: DifficultyPreset.Heroic,
    isAborted: () => secondsOnPortal >= 1 || elapsed >= SIMULATION_LIMIT_SECONDS,
  };

  const result = await new AltarWorkflow().executeRun(ctx);
  assert.equal(result.outcome, RunOutcome.Aborted);
  return secondsOnPortal >= 1;
}

describe("Altar da Ruina branch stages", () => {
  const stageTwoStarts = [
    { x: 2.4, y: 0.639 },
    { x: 0.55, y: 1.289 },
    { x: 0.3, y: 0.289 },
    { x: 4.3, y: 0.639 },
    { x: 3.9, y: 0.989 },
  ];
  for (const start of stageTwoStarts) {
    it(`climbs to the stage 2 portal from (${start.x}, ${start.y})`, async () => {
      assert.ok(
        await reachesPortal(2, STAGE_TWO, start, { x: 3.25, y: 1.289 }),
      );
    });
  }

  const stageThreeStarts = [
    { x: 0.9, y: 1.286 },
    { x: 3.0, y: 0.236 },
    { x: 3.0, y: 1.436 },
    { x: 5.5, y: 1.286 },
  ];
  for (const start of stageThreeStarts) {
    it(`reaches the stage 3 portal from (${start.x}, ${start.y})`, async () => {
      assert.ok(
        await reachesPortal(3, STAGE_THREE, start, { x: 4.66, y: 1.286 }),
      );
    });
  }
});
