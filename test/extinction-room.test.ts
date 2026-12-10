import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import type { Page, WebSocket } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import { parseRunWorkflowCliArgs } from "../src/cli/args.js";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  KeymapPreset,
  RunOutcome,
} from "../src/core/constants.js";
import type { WorkflowExecutionContext } from "../src/core/domain.js";
import { StateSensor } from "../src/core/state-sensor.js";
import { ExtinctionWorkflow } from "../src/workflows/extinction-workflow.js";
import { resolveWorkflow } from "../src/workflows/registry.js";

// Screen points taken from the 2026-12-10 recording that created the room.
const DUNGEON_TAB_POINT = { x: 99, y: 34 } as const;
const SPECIAL_MISSIONS_POINT = { x: 1097, y: 97 } as const;
const CONFIRM_CREATE_POINT = { x: 619, y: 428 } as const;

const CLIENT_TEXTS = {
  en: { row: "Tower of DisappearanceLevel 85None", create: "Create room" },
  pt: { row: "Torre da ExtinçãoNível 85Nenhum", create: "Criar sala" },
} as const;

type Screen = "lobby" | "world" | "special" | "room-list" | "create-dialog" | "room";

interface GameOptions {
  readonly language?: keyof typeof CLIENT_TEXTS;
  readonly screen?: Screen;
  readonly difficulty?: DifficultyPreset;
  /** Room the game already shows, known to the sensor only through the DOM. */
  readonly domRoomName?: string;
}

const MATCH_URL = "https://game.grandchaseweb.com.br/game.html";
const SLOT_COUNT = 4;
const START_BUTTON_BOX = { x: 873, y: 538, width: 188, height: 46 } as const;
const DIFFICULTY_NAMES = [
  { selector: `> div[data-name="0"] > div[data-name="CLASSIC"]`, dif: 0 },
  { selector: `> div[data-name="1"] > div[data-name="CLASSIC"]`, dif: 1 },
  { selector: `> div[data-name="2"] > div[data-name="CLASSIC"]`, dif: 2 },
  { selector: `> div[data-name="3"] > div[data-name="CHAMPION"]`, dif: 3 },
  { selector: `> div[data-name="3"] > div[data-name="MASTER"]`, dif: 4 },
] as const;

function isPoint(
  point: { readonly x: number; readonly y: number },
  x: number,
  y: number,
): boolean {
  return Math.abs(point.x - x) < 1 && Math.abs(point.y - y) < 1;
}

function createGame(options: GameOptions = {}) {
  const texts = CLIENT_TEXTS[options.language ?? "en"];
  const socketListeners: Array<(ws: WebSocket) => void> = [];
  const frameListeners: Array<(frame: { payload: string }) => void> = [];
  let screen: Screen = options.screen ?? "lobby";
  const created: string[] = [];
  const pickedDifficulties: number[] = [];
  const closedSlots = new Set<number>();
  let dif = 0;
  let url: string = GAME_LOBBY_URL;
  let currentDungeon = "";
  let leftRooms = 0;

  const emit = (payload: unknown): void => {
    for (const listener of frameListeners) {
      listener({ payload: JSON.stringify(payload) });
    }
  };

  const emitRoom = (dungeon: string): void => {
    currentDungeon = dungeon;
    screen = "room";
    emit({
      t: "room",
      room: {
        id: 341,
        dungeon,
        state: "waiting",
        max: SLOT_COUNT - closedSlots.size,
        dif,
        closed: [...closedSlots],
        members: [{ slot: 0, char: "elesis" }],
      },
    });
  };

  const element = (
    isVisible: () => boolean,
    click: () => void,
    box: typeof START_BUTTON_BOX | null = null,
  ): Record<string, unknown> => {
    const handle: Record<string, unknown> = {
      first: () => handle,
      last: () => handle,
      nth: () => handle,
      count: async () => (isVisible() ? 1 : 0),
      isVisible: async () => isVisible(),
      click: async () => click(),
      boundingBox: async () => box,
      getAttribute: async () => null,
      evaluate: async () => false,
      locator: () => element(() => false, () => {}),
    };
    return handle;
  };

  const page = {
    url: () => url,
    on: (event: string, listener: (ws: WebSocket) => void) => {
      if (event === "websocket") {
        socketListeners.push(listener);
      }
    },
    isClosed: () => false,
    waitForTimeout: async () => {},
    evaluate: async (fn: { readonly name?: string }) =>
      fn.name === "readDomRoom" && options.domRoomName
        ? {
            dungeonName: options.domRoomName,
            slots: Array.from({ length: SLOT_COUNT }, (_, slot) => ({
              isClosed: false,
              isOpen: slot > 0,
              charName: slot === 0 ? "Elesis" : "",
            })),
            difficulty: { outer: "0", inner: "CLASSIC" },
          }
        : null,
    keyboard: { press: async () => {}, down: async () => {}, up: async () => {} },
    locator: (selector: string, filter?: { readonly hasText: string | RegExp }) => {
      const matches = (text: string): boolean => {
        const wanted = filter?.hasText;
        if (wanted === undefined) {
          return false;
        }
        return typeof wanted === "string"
          ? text.includes(wanted)
          : wanted.test(text);
      };
      if (selector === "div.gspecial-row") {
        return element(
          () => screen === "special" && matches(texts.row),
          () => {
            screen = "room-list";
          },
        );
      }
      if (selector === "div.gw.btn") {
        return element(
          () => screen === "room-list" && matches(texts.create),
          () => {
            screen = "create-dialog";
          },
        );
      }
      if (selector === `div[data-name="btn_exit"]`) {
        return element(
          () => screen === "room",
          () => {
            screen = "lobby";
            currentDungeon = "";
            leftRooms += 1;
            emit({ t: "room", room: null });
          },
        );
      }
      const slot = /user_slot(\d+)"] div\[data-name="open_mark"\]/.exec(selector);
      if (slot) {
        const index = Number(slot[1]);
        return element(
          () => screen === "room" && !closedSlots.has(index),
          () => {
            closedSlots.add(index);
            emitRoom(currentDungeon);
          },
        );
      }
      const picked = DIFFICULTY_NAMES.find((entry) =>
        selector.endsWith(entry.selector),
      );
      if (picked) {
        return element(
          () => screen === "room",
          () => {
            dif = picked.dif;
            pickedDifficulties.push(picked.dif);
            emitRoom(currentDungeon);
          },
        );
      }
      if (selector === "button.gcover-button") {
        return element(
          () => screen === "room",
          () => {
            url = MATCH_URL;
            emit({ t: "g", k: "stage", n: 0 });
            emit({ t: "g", k: "st", s: 0, x: 0.25, y: 0.3, hp: 4702, max: 4702 });
          },
          START_BUTTON_BOX,
        );
      }
      return element(
        () => false,
        () => {},
      );
    },
    mouse: {
      click: async (x: number, y: number) => {
        if (screen === "lobby" && isPoint(DUNGEON_TAB_POINT, x, y)) {
          screen = "world";
        } else if (screen === "world" && isPoint(SPECIAL_MISSIONS_POINT, x, y)) {
          screen = "special";
        } else if (
          screen === "create-dialog" &&
          isPoint(CONFIRM_CREATE_POINT, x, y)
        ) {
          created.push("extinction");
          emitRoom("extinction");
        }
      },
    },
  } as unknown as Page;

  const sensor = new StateSensor(page);
  // The real waitFor polls the wall clock; the fake game reacts synchronously.
  sensor.waitFor = async (predicate, _timeoutMs, isAborted) =>
    !isAborted?.() && predicate(sensor.getSnapshot());
  sensor.attach();
  for (const listener of socketListeners) {
    listener({
      on: (event: string, onFrame: (frame: { payload: string }) => void) => {
        if (event === "framereceived") {
          frameListeners.push(onFrame);
        }
      },
    } as unknown as WebSocket);
  }

  const ctx: WorkflowExecutionContext = {
    page,
    sensor,
    character: resolveCharacter("elesis", KeymapPreset.Arrows),
    difficulty: options.difficulty ?? DifficultyPreset.Normal,
    isAborted: () => false,
  };

  return {
    ctx,
    sensor,
    created,
    emitRoom,
    pickedDifficulties,
    closedSlots,
    leftRooms: () => leftRooms,
  };
}

describe("Torre da Extincao: selecao", () => {
  it("e um Workflow escolhivel na CLI e no painel como `extinction`", async () => {
    const args = parseRunWorkflowCliArgs(["--workflow", "extinction"]);
    assert.equal(resolveWorkflow(args.workflow).name, "extinction");

    const dashboard = await fs.readFile(
      path.resolve(process.cwd(), "src/ui/dashboard.html"),
      "utf-8",
    );
    assert.match(dashboard, /<option value="extinction">Torre da Extinção/);
    assert.match(dashboard, /extinction: false/);
  });
});

describe("Torre da Extincao: preparacao da sala", () => {
  for (const language of ["en", "pt"] as const) {
    it(`cria a sala pelas missoes especiais com o cliente em "${language}"`, async () => {
      const game = createGame({ language });

      await new ExtinctionWorkflow().prepareRoom(game.ctx);

      assert.deepEqual(game.created, ["extinction"]);
      assert.equal(game.sensor.getSnapshot().room?.dungeon, "extinction");
    });
  }
});

describe("Torre da Extincao: sala que ja existe", () => {
  for (const domRoomName of ["Tower of Disappearance", "Torre da Extinção"]) {
    it(`reaproveita a sala exibida como "${domRoomName}"`, async () => {
      const game = createGame({ screen: "room", domRoomName });

      await new ExtinctionWorkflow().prepareRoom(game.ctx);

      assert.equal(game.sensor.getSnapshot().room?.dungeon, "extinction");
      assert.equal(game.leftRooms(), 0);
      assert.deepEqual(game.created, []);
    });
  }

  it("abandona a sala de outro mapa antes de criar a da Torre", async () => {
    const game = createGame();
    game.emitRoom("berkas");

    await new ExtinctionWorkflow().prepareRoom(game.ctx);

    assert.equal(game.leftRooms(), 1);
    assert.deepEqual(game.created, ["extinction"]);
  });
});

describe("Torre da Extincao: inicio da partida", () => {
  const cases = [
    { difficulty: DifficultyPreset.Normal, dif: 0 },
    { difficulty: DifficultyPreset.Hard, dif: 1 },
    { difficulty: DifficultyPreset.VeryHard, dif: 2 },
    { difficulty: DifficultyPreset.Heroic, dif: 3 },
    // Infernal does not exist on this map, so both presets stop at Heroic.
    { difficulty: DifficultyPreset.Master, dif: 3 },
    { difficulty: DifficultyPreset.AutoMaster, dif: 3 },
  ];

  for (const { difficulty, dif } of cases) {
    it(`com "${difficulty}" fecha as vagas, escolhe a dificuldade e inicia`, async () => {
      const game = createGame({ difficulty });
      const workflow = new ExtinctionWorkflow();

      await workflow.prepareRoom(game.ctx);
      await workflow.executeRun(game.ctx);

      assert.deepEqual([...game.closedSlots], [1, 2, 3]);
      assert.equal(game.sensor.getSnapshot().room?.dif, dif);
      assert.ok(!game.pickedDifficulties.includes(4));
      assert.equal(game.sensor.getSnapshot().isInMatch, true);
    });
  }

  it("falha com motivo claro enquanto o combate dos andares nao existe", async () => {
    const game = createGame();
    const workflow = new ExtinctionWorkflow();

    await workflow.prepareRoom(game.ctx);
    const result = await workflow.executeRun(game.ctx);

    assert.equal(result.outcome, RunOutcome.Failed);
    assert.match(result.reason ?? "", /nao implementado/);
  });
});
