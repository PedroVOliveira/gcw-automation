import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Page } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  KeymapPreset,
  RunOutcome,
} from "../src/core/constants.js";
import type { WorkflowExecutionContext } from "../src/core/domain.js";
import type { MonsterSnapshot, StateSensor } from "../src/core/state-sensor.js";
import { ExtinctionWorkflow } from "../src/workflows/extinction-workflow.js";

type Platform = readonly [y: number, fromX: number, toX: number];

interface Point {
  readonly x: number;
  readonly y: number;
}

interface Foe extends Point {
  readonly id: number;
  readonly maxHp: number;
  /** The floor ends when every boss on it is dead. */
  readonly isBoss?: boolean;
  /** Keeps the foe alive for tests that watch which keys are pressed. */
  readonly isUnkillable?: boolean;
}

interface Floor {
  readonly platforms: readonly Platform[];
  /** Where the game opens the way to the next floor. */
  readonly portal?: Point;
  readonly spawn: Point;
  readonly foes: readonly Foe[];
}

// Footholds of the game's three Tower maps: world height is (row + 2) * 0.05.
const MAP_01: readonly Platform[] = [
  [0.3, 0, 4.5],
  [0.7, 0.7, 2.9], [0.7, 3.5, 4.5],
  [1.1, 0, 0.75], [1.1, 1.25, 2.5], [1.1, 3.25, 4.5],
  [1.5, 0, 1.5], [1.5, 2.25, 4],
];
const MAP_02: readonly Platform[] = [
  [0.3, 0, 4.5],
  [0.7, 0, 1], [0.7, 2.25, 4.5],
  [1.1, 0, 1.25], [1.1, 2, 3.25], [1.1, 3.75, 4.5],
  [1.5, 0.5, 2.25], [1.5, 3, 4.5],
];
const MAP_03: readonly Platform[] = [
  [0.3, 0, 4.5],
  [0.65, 0.75, 1.75], [0.7, 0, 0.75], [0.7, 2.75, 3.75], [0.75, 3.75, 4.5],
  [1.05, 1, 2.75], [1.1, 2.75, 3.75],
  [1.4, 0, 0.5], [1.45, 0.5, 1.5], [1.55, 3.25, 4.5],
];

// Monster ids and positions seen in the Heroic recording.
const CURSED_STONE: Foe = { id: 865, x: 2.25, y: 0.3, maxHp: 196_917 };
const GORGOS_FLOOR: Floor = {
  portal: { x: 1.99, y: 1.1 },
  platforms: MAP_01,
  spawn: { x: 0.25, y: 0.3 },
  foes: [
    { id: 866, x: 1.2, y: 0.7, maxHp: 187_005, isBoss: true },
    { id: 866, x: 2.66, y: 0.7, maxHp: 187_005, isBoss: true },
    { id: 882, x: 1.99, y: 0.3, maxHp: 8_561 },
  ],
};
const GADOSEN_FLOOR: Floor = {
  portal: { x: 1.03, y: 1.5 },
  platforms: MAP_02,
  spawn: { x: 0.6, y: 1.5 },
  foes: [{ id: 869, x: 1.56, y: 0.3, maxHp: 337_021, isBoss: true }],
};
const KAMIKI_FLOOR: Floor = {
  portal: { x: 1.29, y: 1.1 },
  platforms: MAP_01,
  spawn: { x: 0.6, y: 1.5 },
  foes: [{ id: 867, x: 1.42, y: 0.7, maxHp: 323_891, isBoss: true }],
};
const GAIKOZ_FLOOR: Floor = {
  portal: { x: 2.25, y: 0.3 },
  platforms: MAP_02,
  spawn: { x: 0.6, y: 1.5 },
  foes: [{ id: 868, x: 2.62, y: 0.7, maxHp: 337_630, isBoss: true }],
};
const CAZEAJE_FLOOR: Floor = {
  platforms: MAP_03,
  spawn: { x: 0.6, y: 1.45 },
  foes: [{ id: 877, x: 2.3, y: 0.3, maxHp: 901_313, isBoss: true }],
};
const RECORDED_TOWER: readonly Floor[] = [
  GORGOS_FLOOR,
  GADOSEN_FLOOR,
  KAMIKI_FLOOR,
  GAIKOZ_FLOOR,
  CAZEAJE_FLOOR,
];

// Observed in the game: walk speed, jump height and time to the apex.
const WALK_SPEED = 0.37;
const DASH_SPEED = 1;
const DOUBLE_TAP_MS = 150;
const JUMP_HEIGHT = 0.47;
const APEX_SECONDS = 0.45;
const GRAVITY = (2 * JUMP_HEIGHT) / APEX_SECONDS ** 2;
// One row of the map: the game's walk follows footholds this far up or down.
const STEP_HEIGHT = 0.05;
const STEP_MS = 10;
const HITS_TO_KILL = 3;
const HIT_RANGE_X = 0.45;
const HIT_RANGE_Y = 0.15;
const STAGE_TRANSITION_MS = 1_500;
const DEFAULT_PORTAL: Point = { x: 2, y: 0.3 };
// The farthest from a portal the winning recording still changed floors.
const PORTAL_REACH_X = 0.13;
const SIMULATION_LIMIT_MS = 180_000;

const SKILL_KEYS = new Set(["KeyG", "KeyD", "KeyB", "KeyS", "KeyA"]);
const ATTACK_KEYS = new Set(["KeyZ", ...SKILL_KEYS]);

interface TowerOptions {
  readonly floors?: readonly Floor[];
  /** The floor the character is already on; its index picks the game map. */
  readonly startStage?: number;
  readonly diesAfterMs?: number;
  /** How long the game stays in a skill animation, ignoring other skills. */
  readonly skillAnimMs?: number;
  /** The skills the character has MP for; every one of them by default. */
  readonly castableKeys?: readonly string[];
  /** A basic attack animation that starts as the first skill is pressed. */
  readonly comboAnimOnFirstSkill?: string;
  /** What the character plays between skills once the one on G transforms it. */
  readonly transformedAnim?: string;
  readonly hp?: number;
  readonly petrifiedWindows?: ReadonlyArray<
    readonly [fromMs: number, toMs: number]
  >;
  readonly stopAfterMs?: number;
}

interface KeyPress {
  readonly key: string;
  readonly at: number;
  readonly x: number;
  readonly y: number;
}

// Observed in the defeat recording: the game ends the run by itself.
const FINISH_AFTER_DEATH_MS = 8_600;
// A tick already under way when the character dies may still finish its taps.
const REACTION_MS = 500;

function createTower(options: TowerOptions = {}) {
  const floors = options.floors ?? RECORDED_TOWER;
  const character = resolveCharacter("elesis", KeymapPreset.Arrows);
  const { movement } = character.combatProfile;

  const held = new Set<string>();
  const hitIds: number[] = [];
  const clearedFloors: number[] = [];
  const releasedAt = new Map<string, number>();
  const presses: KeyPress[] = [];
  const casts: KeyPress[] = [];
  let skillAnim = "";
  let skillAnimUntil = 0;
  let skillCastSeq = 0;
  let comboAnim = options.comboAnimOnFirstSkill;
  let isTransformed = false;
  let elapsed = 0;
  let stage = options.startStage ?? 0;
  let x = 0;
  let y = 0;
  let verticalSpeed = 0;
  let isGrounded = false;
  let facingRight = true;
  let dashKey: string | null = null;
  let droppedFrom: number | null = null;
  let hits: number[] = [];
  let clearedAt: number | null = null;
  let enteredPortalAt: number | null = null;
  let won = false;
  let isInMatch = true;
  let chestPicked = false;
  let finishedApiSeen = false;
  const pressedAfterDeath: string[] = [];
  const isDead = (): boolean =>
    options.diesAfterMs !== undefined && elapsed >= options.diesAfterMs;

  const floor = (): Floor => {
    const current = floors[stage];
    assert.ok(current, `no floor ${stage}`);
    return current;
  };

  const enterFloor = (): void => {
    ({ x, y } = floor().spawn);
    verticalSpeed = 0;
    isGrounded = false;
    droppedFrom = null;
    hits = floor().foes.map(() => 0);
    clearedAt = null;
    enteredPortalAt = null;
  };
  enterFloor();

  const portal = (): Point => floor().portal ?? DEFAULT_PORTAL;

  const isOver = ([, fromX, toX]: Platform): boolean => x >= fromX && x <= toX;
  const isAlive = (index: number): boolean =>
    floor().foes[index]?.isUnkillable === true ||
    (hits[index] ?? 0) < HITS_TO_KILL;

  const step = (): void => {
    elapsed += STEP_MS;
    if (
      options.diesAfterMs !== undefined &&
      elapsed >= options.diesAfterMs + FINISH_AFTER_DEATH_MS
    ) {
      finishedApiSeen = true;
      isInMatch = false;
    }
    const seconds = STEP_MS / 1_000;
    const direction =
      Number(held.has(movement.right)) - Number(held.has(movement.left));
    const speed = dashKey && held.has(dashKey) ? DASH_SPEED : WALK_SPEED;
    x = Math.min(4.5, Math.max(0, x + direction * speed * seconds));
    if (direction !== 0) {
      facingRight = direction > 0;
    }
    if (isGrounded) {
      const under = [0, STEP_HEIGHT, -STEP_HEIGHT]
        .map((rise) =>
          floor().platforms.find(
            (p) => Math.abs(p[0] - y - rise) < 1e-9 && isOver(p),
          ),
        )
        .find((p) => p !== undefined);
      if (under) {
        y = under[0];
      } else {
        isGrounded = false;
      }
    }
    if (!isGrounded) {
      const previousY = y;
      verticalSpeed -= GRAVITY * seconds;
      y += verticalSpeed * seconds;
      // Platforms are one-way: only a falling character lands.
      const landing = floor().platforms.find(
        (p) =>
          verticalSpeed < 0 &&
          p[0] !== droppedFrom &&
          previousY >= p[0] &&
          y <= p[0] &&
          isOver(p),
      );
      if (landing) {
        y = landing[0];
        verticalSpeed = 0;
        isGrounded = true;
        droppedFrom = null;
      }
    }

    const bosses = floor().foes.map((foe, index) => !foe.isBoss || !isAlive(index));
    if (clearedAt === null && bosses.every(Boolean)) {
      clearedAt = elapsed;
      clearedFloors.push(stage);
    }
    if (stage === floors.length - 1) {
      won ||=
        clearedAt !== null && elapsed - clearedAt >= STAGE_TRANSITION_MS;
    } else if (
      enteredPortalAt !== null &&
      elapsed - enteredPortalAt >= STAGE_TRANSITION_MS
    ) {
      stage += 1;
      enterFloor();
    }
  };

  const advance = (ms: number): void => {
    for (let t = 0; t < ms; t += STEP_MS) {
      step();
    }
    mock.timers.tick(ms);
  };

  const attack = (): void => {
    floor().foes.forEach((foe, index) => {
      const ahead = facingRight ? foe.x - x : x - foe.x;
      if (
        isAlive(index) &&
        Math.abs(foe.x - x) <= HIT_RANGE_X &&
        ahead >= -0.05 &&
        Math.abs(foe.y - y) <= HIT_RANGE_Y
      ) {
        hits[index] = (hits[index] ?? 0) + 1;
        hitIds.push(foe.id);
      }
    });
  };

  const press = (key: string): void => {
    presses.push({ key, at: elapsed, x, y });
    const isCastable = options.castableKeys?.includes(key) ?? true;
    if (SKILL_KEYS.has(key) && comboAnim !== undefined) {
      // The game ignores the skill, and the sensor counts the new animation.
      skillAnim = comboAnim;
      skillAnimUntil = elapsed + 400;
      skillCastSeq += 1;
      comboAnim = undefined;
    } else if (
      SKILL_KEYS.has(key) &&
      isCastable &&
      elapsed >= skillAnimUntil
    ) {
      casts.push({ key, at: elapsed, x, y });
      skillAnim = `skill_elesis1_${key}`;
      skillAnimUntil = elapsed + (options.skillAnimMs ?? 0);
      skillCastSeq += 1;
      isTransformed ||= key === "KeyG" && options.transformedAnim !== undefined;
    }
    if (isDead() && elapsed >= (options.diesAfterMs ?? 0) + REACTION_MS) {
      pressedAfterDeath.push(key);
    }
    if (key === movement.left || key === movement.right) {
      facingRight = key === movement.right;
      const released = releasedAt.get(key) ?? Number.NEGATIVE_INFINITY;
      dashKey = elapsed - released <= DOUBLE_TAP_MS ? key : null;
    }
    if (key === movement.up && isGrounded) {
      isGrounded = false;
      verticalSpeed = GRAVITY * APEX_SECONDS;
    }
    const isOnPortal =
      clearedAt !== null &&
      isGrounded &&
      Math.abs(x - portal().x) <= PORTAL_REACH_X &&
      Math.abs(y - portal().y) < 0.01;
    if (key === movement.down && isOnPortal) {
      enteredPortalAt ??= elapsed;
    } else if (key === movement.down && isGrounded && y > 0.31) {
      isGrounded = false;
      droppedFrom = y;
    }
    if (ATTACK_KEYS.has(key)) {
      attack();
    }
    if (won && key === "Digit2") {
      chestPicked = true;
    } else if (chestPicked && key === "KeyZ") {
      isInMatch = false;
    }
  };

  const keyDown = async (key: string): Promise<void> => {
    held.add(key);
    press(key);
  };
  const keyUp = async (key: string): Promise<void> => {
    held.delete(key);
    releasedAt.set(key, elapsed);
  };
  const noElement = {
    first: () => noElement,
    last: () => noElement,
    isVisible: async () => false,
    click: async () => {},
  };
  const page = {
    url: () => "https://game.grandchaseweb.com.br/game.html",
    evaluate: async () => null,
    waitForTimeout: async (ms: number) => advance(ms),
    mouse: { click: async () => {} },
    locator: () => noElement,
    keyboard: {
      down: keyDown,
      up: keyUp,
      press: async (key: string) => {
        await keyDown(key);
        await keyUp(key);
      },
    },
  } as unknown as Page;

  const monsters = (): MonsterSnapshot[] =>
    [...floor().foes, CURSED_STONE].map((foe, slot) => ({
      slot,
      monsterId: foe.id,
      x: foe.x,
      y: foe.y,
      facingRight: false,
      anim: "wait",
      hp: foe === CURSED_STONE || isAlive(slot) ? foe.maxHp : 0,
      maxHp: foe.maxHp,
    }));

  const playerAnim = (): string => {
    const isPetrified = options.petrifiedWindows?.some(
      ([fromMs, toMs]) => elapsed >= fromMs && elapsed < toMs,
    );
    if (isPetrified) {
      return "common_stonecurse";
    }
    if (elapsed < skillAnimUntil) {
      return skillAnim;
    }
    return (isTransformed && options.transformedAnim) || "elesis_wait";
  };

  const snapshot = () => ({
    isInMatch,
    isInLobby: !isInMatch,
    won,
    finishedApiSeen,
    chestPickedApiSeen: chestPicked,
    room: isInMatch ? null : { dungeon: "extinction", state: "waiting" },
    stage,
    mp: 4,
    skillCastSeq,
    player: {
      x,
      y,
      facingRight,
      hp: isDead() ? 0 : (options.hp ?? 4_702),
      maxHp: 4_702,
      anim: playerAnim(),
      stage,
    },
  });

  const sensor = {
    getSnapshot: snapshot,
    getLivingMonstersForCurrentStage: () => monsters().filter((m) => m.hp > 0),
    getPortalForCurrentStage: () =>
      clearedAt === null || stage === floors.length - 1
        ? null
        : { ...portal(), gate: false, stage },
    resetMatchState: () => {},
    waitFor: async (
      predicate: (snap: ReturnType<typeof snapshot>) => boolean,
    ) => predicate(snapshot()),
  } as unknown as StateSensor;

  const ctx: WorkflowExecutionContext = {
    page,
    sensor,
    character,
    difficulty: DifficultyPreset.Heroic,
    isAborted: () =>
      elapsed >= (options.stopAfterMs ?? SIMULATION_LIMIT_MS),
  };

  return {
    ctx,
    held,
    hitIds,
    presses,
    casts,
    profile: character.combatProfile,
    clearedFloors,
    pressedAfterDeath,
    isBackInRoom: () => !isInMatch,
  };
}

async function runTower(tower: ReturnType<typeof createTower>) {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    return await new ExtinctionWorkflow().executeRun(tower.ctx);
  } finally {
    mock.timers.reset();
  }
}

/** A map 01 floor with a single boss. */
function oneBossFloor(spawn: Point, boss: Point): Floor {
  return {
    platforms: MAP_01,
    spawn,
    foes: [{ id: 866, ...boss, maxHp: 187_005, isBoss: true }],
  };
}

// The first stage of the tower that uses each map.
const MAP_STAGES = { "01": 0, "02": 1, "03": 4 } as const;

/** A tower that starts and ends on one map, with a single boss at `boss`. */
function oneBossTower(
  map: keyof typeof MAP_STAGES,
  spawn: Point,
  boss: Point,
) {
  const platforms = { "01": MAP_01, "02": MAP_02, "03": MAP_03 }[map];
  const floor: Floor = {
    platforms,
    spawn,
    foes: [{ id: 866, ...boss, maxHp: 187_005, isBoss: true }],
  };
  const startStage = MAP_STAGES[map];
  return createTower({
    floors: Array.from({ length: startStage + 1 }, () => floor),
    startStage,
  });
}

describe("Torre da Extincao: andares", () => {
  it("vence os 5 andares, coleta o bau, volta para a sala e solta as teclas", async () => {
    const level = (floor: Floor): Floor => ({
      ...floor,
      spawn: { x: floor.spawn.x, y: 0.3 },
      foes: floor.foes.map((foe) => ({ ...foe, y: 0.3 })),
    });
    const tower = createTower({ floors: RECORDED_TOWER.map(level) });

    const result = await runTower(tower);

    assert.equal(result.outcome, RunOutcome.Victory);
    assert.deepEqual(tower.clearedFloors, [0, 1, 2, 3, 4]);
    assert.ok(tower.isBackInRoom());
    assert.deepEqual([...tower.held], []);
  });

  it("vence a torre com os bosses e os pontos de entrada da gravacao", async () => {
    const tower = createTower();

    const result = await runTower(tower);

    assert.equal(result.outcome, RunOutcome.Victory);
    assert.deepEqual(tower.clearedFloors, [0, 1, 2, 3, 4]);
  });

  const routes: ReadonlyArray<
    readonly [map: keyof typeof MAP_STAGES, from: Point, to: Point]
  > = [
    // Climbing, including from under no platform at all.
    ["01", { x: 0.25, y: 0.3 }, { x: 1.2, y: 0.7 }],
    ["01", { x: 3.2, y: 0.3 }, { x: 2.66, y: 0.7 }],
    ["01", { x: 0.2, y: 0.3 }, { x: 3, y: 1.5 }],
    ["02", { x: 1.6, y: 0.3 }, { x: 2.62, y: 0.7 }],
    ["02", { x: 0.4, y: 0.3 }, { x: 4, y: 1.5 }],
    ["03", { x: 2.3, y: 0.3 }, { x: 4.2, y: 1.55 }],
    // Dropping, one platform at a time.
    ["01", { x: 0.5, y: 1.5 }, { x: 4.2, y: 0.3 }],
    ["02", { x: 4.4, y: 1.5 }, { x: 0.2, y: 0.3 }],
    ["02", { x: 2, y: 1.5 }, { x: 2.6, y: 0.7 }],
    ["03", { x: 0.6, y: 1.45 }, { x: 3.2, y: 0.7 }],
    // Same height on the other side of a gap.
    ["01", { x: 1, y: 0.7 }, { x: 4.2, y: 0.7 }],
  ];
  for (const [map, from, to] of routes) {
    it(`no mapa ${map} vai de (${from.x}, ${from.y}) ate o boss em (${to.x}, ${to.y})`, async () => {
      const result = await runTower(oneBossTower(map, from, to));

      assert.equal(result.outcome, RunOutcome.Victory);
    });
  }

  for (const [map, platforms] of Object.entries({
    "01": MAP_01,
    "02": MAP_02,
    "03": MAP_03,
  }) as Array<[keyof typeof MAP_STAGES, readonly Platform[]]>) {
    it(`no mapa ${map} chega de qualquer plataforma a qualquer outra`, async () => {
      const middle = ([height, fromX, toX]: Platform): Point => ({
        x: (fromX + toX) / 2,
        y: height,
      });
      const stuck: string[] = [];

      for (const from of platforms) {
        for (const to of platforms.filter((p) => p !== from)) {
          const tower = oneBossTower(map, middle(from), middle(to));
          const result = await runTower(tower);
          if (result.outcome !== RunOutcome.Victory) {
            stuck.push(`[${from.join()}] -> [${to.join()}]`);
          }
        }
      }

      assert.deepEqual(stuck, []);
    });
  }

  it("sobe ate o portal anunciado e aperta baixo para passar de andar", async () => {
    const first: Floor = {
      ...oneBossFloor({ x: 1, y: 0.3 }, { x: 1.4, y: 0.3 }),
      portal: { x: 2, y: 1.1 },
    };
    const last = oneBossFloor({ x: 1, y: 0.3 }, { x: 1.4, y: 0.3 });
    const tower = createTower({ floors: [first, last] });

    const result = await runTower(tower);

    assert.equal(result.outcome, RunOutcome.Victory);
    assert.deepEqual(tower.clearedFloors, [0, 1]);
  });

  // Lisnar's Prayer revives through a key press, so a dead character gets none.
  for (const diesAfterMs of [500, 30_000]) {
    it(`morte aos ${diesAfterMs}ms e derrota e nenhuma tecla e apertada`, async () => {
      const unreachable: Floor = {
        platforms: MAP_01,
        spawn: { x: 0.25, y: 0.3 },
        foes: [{ id: 866, x: 4, y: 0.3, maxHp: 187_005 }],
      };
      const floor: Floor = {
        ...unreachable,
        foes: [
          ...unreachable.foes,
          // A boss that never shows up keeps the floor from ending.
          { id: 866, x: -9, y: 0.3, maxHp: 1, isBoss: true },
        ],
      };
      const tower = createTower({ floors: [floor], diesAfterMs });

      const result = await runTower(tower);

      assert.equal(result.outcome, RunOutcome.Defeat);
      assert.deepEqual(tower.pressedAfterDeath, []);
      assert.deepEqual([...tower.held], []);
    });
  }

  it("nunca ataca a pedra amaldicoada, mesmo com mais HP que o boss e no caminho", async () => {
    const tower = oneBossTower("01", { x: 2.1, y: 0.3 }, { x: 0.5, y: 0.3 });

    const result = await runTower(tower);

    assert.equal(result.outcome, RunOutcome.Victory);
    assert.deepEqual([...new Set(tower.hitIds)], [866]);
  });
});

/** A boss that survives the test, next to the spawn. */
function standingBoss(monsterId: number): Floor {
  return {
    platforms: MAP_01,
    spawn: { x: 1, y: 0.3 },
    foes: [
      {
        id: monsterId,
        x: 1.3,
        y: 0.3,
        maxHp: 337_021,
        isBoss: true,
        isUnkillable: true,
      },
    ],
  };
}

const OBSERVATION_MS = 6_000;
// Longer than a tick plus the taps in it, shorter than any artificial wait.
const BACK_TO_BACK_MS = 600;

describe("Torre da Extincao: Gadosen", () => {
  it("usa as skills prontas em sequencia, sem espera entre elas", async () => {
    const tower = createTower({
      floors: [standingBoss(869)],
      skillAnimMs: 300,
      stopAfterMs: OBSERVATION_MS,
    });

    await runTower(tower);

    const firstCasts = tower.casts.slice(0, 4);
    assert.deepEqual(
      firstCasts.map((cast) => cast.key),
      ["KeyG", "KeyD", "KeyB", "KeyS"],
    );
    for (let i = 1; i < firstCasts.length; i += 1) {
      const gap = (firstCasts[i]?.at ?? 0) - (firstCasts[i - 1]?.at ?? 0);
      assert.ok(gap <= BACK_TO_BACK_MS, `skills a ${gap}ms uma da outra`);
    }
  });

  it("chama o pet junto com a primeira skill", async () => {
    const tower = createTower({
      floors: [standingBoss(869)],
      skillAnimMs: 300,
      stopAfterMs: OBSERVATION_MS,
    });

    await runTower(tower);

    const petAt = tower.presses.find((p) => p.key === "ShiftLeft")?.at;
    assert.ok(petAt !== undefined, "pet nao foi usado");
    assert.ok(petAt <= BACK_TO_BACK_MS, `pet so aos ${petAt}ms`);
  });

  it("nao aperta outra skill enquanto a animacao da anterior roda", async () => {
    const skillAnimMs = 2_800;
    const tower = createTower({
      floors: [standingBoss(869)],
      skillAnimMs,
      stopAfterMs: 3 * skillAnimMs,
    });

    await runTower(tower);

    const skillPresses = tower.presses.filter((p) => SKILL_KEYS.has(p.key));
    assert.deepEqual(skillPresses, tower.casts);
    const [first, second] = tower.casts;
    assert.ok(first && second);
    const gap = second.at - first.at;
    assert.ok(gap <= skillAnimMs + BACK_TO_BACK_MS, `esperou ${gap}ms`);
  });

  it("sem MP para skills, os ataques basicos continuam saindo", async () => {
    const basicAttacks = async (bossId: number): Promise<number> => {
      const tower = createTower({
        floors: [standingBoss(bossId)],
        castableKeys: [],
        stopAfterMs: 30_000,
      });
      await runTower(tower);
      return tower.presses.filter((p) => p.key === "KeyZ").length;
    };

    const againstGadosen = await basicAttacks(869);
    const againstOtherBoss = await basicAttacks(867);

    assert.ok(
      againstGadosen >= 0.75 * againstOtherBoss,
      `${againstGadosen} ataques no Gadosen, ${againstOtherBoss} no Kamiki`,
    );
  });

  it("com MP so para a skill mais barata, ela ainda e usada", async () => {
    const tower = createTower({
      floors: [standingBoss(869)],
      castableKeys: ["KeyS"],
      stopAfterMs: OBSERVATION_MS,
    });

    await runTower(tower);

    assert.equal(tower.casts[0]?.key, "KeyS");
  });

  // Animations seen in the recordings while only the basic attack was used.
  for (const anim of [
    "skill_elesis1_combo_a_1",
    "skill_elesis1_combo_a_up_2_atk2",
    "skill_elesis1_super_dash",
    "skill_elesis1_jump_atk",
    "elesis1_special4_combo_a",
  ]) {
    it(`a animacao ${anim} nao conta como skill lancada`, async () => {
      const tower = createTower({
        floors: [standingBoss(869)],
        comboAnimOnFirstSkill: anim,
        stopAfterMs: OBSERVATION_MS,
      });

      await runTower(tower);

      assert.equal(tower.presses.find((p) => SKILL_KEYS.has(p.key))?.key, "KeyG");
      assert.ok(
        tower.casts.some((cast) => cast.key === "KeyG"),
        "a skill perdida ficou em cooldown",
      );
    });
  }

  // Seen in the real game: after the skill on G only the basic attack came out.
  it("segue usando skills e pet com o personagem transformado", async () => {
    const tower = createTower({
      floors: [standingBoss(869)],
      transformedAnim: "elesis1_special4_combo_a",
      stopAfterMs: 20_000,
    });

    await runTower(tower);

    const transformedAt = tower.casts.find((c) => c.key === "KeyG")?.at;
    assert.ok(transformedAt !== undefined, "a skill do G nao saiu");
    const after = new Set(
      tower.presses.filter((p) => p.at > transformedAt).map((p) => p.key),
    );
    for (const key of ["KeyA", "KeyS", "KeyD", "ShiftLeft"]) {
      assert.ok(after.has(key), `${key} ficou travada`);
    }
  });

  it("usa pocao enquanto desce as plataformas ate ele", async () => {
    const tower = createTower({
      floors: [
        {
          ...standingBoss(869),
          platforms: MAP_02,
          spawn: { x: 0.6, y: 1.5 },
        },
      ],
      hp: 100,
      stopAfterMs: OBSERVATION_MS,
    });

    await runTower(tower);

    const potion = tower.presses.find(
      (p) => p.key === tower.profile.hpPotionKey,
    );
    assert.ok(potion, "nenhuma pocao usada");
    assert.ok(potion.y > 1.4, `pocao so depois de descer (y=${potion.y})`);
  });

  // Seen in the real game: the skill on G kept failing and the others sat ready.
  it("na Cazeaje usa as outras 4 skills mesmo com a do G falhando", async () => {
    const tower = createTower({
      floors: [standingBoss(877)],
      castableKeys: ["KeyA", "KeyS", "KeyD", "KeyB"],
      stopAfterMs: 30_000,
    });

    await runTower(tower);

    assert.deepEqual(
      [...new Set(tower.casts.map((cast) => cast.key))].sort(),
      ["KeyA", "KeyB", "KeyD", "KeyS"],
    );
  });

  it("registra cada petrificacao uma unica vez no console", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const tower = createTower({
      floors: [standingBoss(869)],
      petrifiedWindows: [
        [1_000, 3_700],
        [5_000, 7_700],
      ],
      stopAfterMs: 9_000,
    });

    await runTower(tower);

    const petrifications = log.mock.calls.filter((call) =>
      /petrificad/i.test(String(call.arguments[0])),
    );
    assert.equal(petrifications.length, 2);
  });

  for (const gadosenId of [869, 876]) {
    it(`so ataca o Gadosen ${gadosenId} enquanto ele esta vivo`, async () => {
      const tower = createTower({
        floors: [
          {
            platforms: MAP_01,
            spawn: { x: 0.25, y: 0.3 },
            foes: [
              // Stronger than the Gadosen and right on the way to it.
              { id: 866, x: 0.5, y: 0.3, maxHp: 901_313 },
              { id: gadosenId, x: 2, y: 0.3, maxHp: 337_021, isBoss: true },
            ],
          },
        ],
      });

      const result = await runTower(tower);

      assert.equal(result.outcome, RunOutcome.Victory);
      assert.deepEqual(
        tower.hitIds.slice(0, HITS_TO_KILL),
        Array.from({ length: HITS_TO_KILL }, () => gadosenId),
      );
    });
  }
});
