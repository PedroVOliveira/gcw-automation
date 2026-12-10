import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  KeymapPreset,
  WorkflowName,
} from "../src/core/constants.js";
import type { WorkflowExecutionContext } from "../src/core/domain.js";
import type {
  GameStateSnapshot,
  RoomSnapshot,
  StateSensor,
} from "../src/core/state-sensor.js";
import { configureRoomBeforeStart } from "../src/workflows/dungeon-base.js";

interface GameSceneFixtureOptions {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly includeRoomDom: boolean;
  readonly lockedDifs?: readonly number[];
  readonly refuseDifsWithModal?: readonly number[];
  readonly initialDif?: number;
  readonly delayDifUpdateMs?: number;
}

const GCSCREEN_DIFFICULTY_POSITIONS = [
  { dif: 0, outer: "0", inner: "CLASSIC", x: 1071, y: 397 },
  { dif: 1, outer: "1", inner: "CLASSIC", x: 1125, y: 397 },
  { dif: 2, outer: "2", inner: "CLASSIC", x: 1179, y: 397 },
  { dif: 3, outer: "3", inner: "CHAMPION", x: 1233, y: 397 },
  { dif: 4, outer: "3", inner: "MASTER", x: 1287, y: 397 },
] as const;

function buildGameRoomHtml(options: GameSceneFixtureOptions): string {
  const lockedSet = new Set(options.lockedDifs ?? []);
  const refuseModalSet = new Set(options.refuseDifsWithModal ?? []);
  const scale = Math.min(
    options.viewportWidth / 1366,
    options.viewportHeight / 768,
  );
  const tx = (options.viewportWidth - 1366 * scale) / 2;
  const ty = (options.viewportHeight - 768 * scale) / 2;

  const domButtonsHtml = GCSCREEN_DIFFICULTY_POSITIONS.map((btn) => {
    const isLocked = lockedSet.has(btn.dif);
    const ariaAttr =
      isLocked && btn.dif === 4 ? ' aria-disabled="true"' : "";
    const classAttr =
      isLocked && btn.dif !== 4 ? ' class="locked"' : "";
    const closeGroupHtml = isLocked
      ? '<div data-name="close_group" style="display:block;width:10px;height:10px;"></div>'
      : '<div data-name="close_group" style="display:none;width:10px;height:10px;"></div>';

    // Position the inner button inside .gcscreen centered at (btn.x, btn.y) with 44x36 hitbox
    return `
      <div data-name="${btn.outer}">
        <div
          data-name="${btn.inner}"
          data-dif="${btn.dif}"
          data-source="room"
          ${ariaAttr}${classAttr}
          style="position:absolute;left:${btn.x - 22}px;top:${btn.y - 18}px;width:44px;height:36px;cursor:pointer;"
        >
          ${closeGroupHtml}
        </div>
      </div>
    `;
  }).join("\n");

  const hiddenDuplicateDomHtml = GCSCREEN_DIFFICULTY_POSITIONS.map(
    (btn) => `
      <div data-name="${btn.outer}">
        <div
          data-name="${btn.inner}"
          data-dif="${btn.dif}"
          data-source="hidden-create-dlg"
          style="position:absolute;left:10px;top:10px;width:44px;height:36px;"
        ></div>
      </div>
    `,
  ).join("\n");

  const coordHitZonesHtml = !options.includeRoomDom
    ? GCSCREEN_DIFFICULTY_POSITIONS.map(
        (btn) => `
          <div
            class="canvas-hit-zone"
            data-dif="${btn.dif}"
            style="position:absolute;left:${btn.x - 22}px;top:${btn.y - 18}px;width:44px;height:36px;"
          ></div>
        `,
      ).join("\n")
    : "";

  return `
    <!doctype html>
    <html>
      <head>
        <style>
          html, body {
            margin: 0;
            padding: 0;
            width: 100%;
            height: 100%;
            overflow: hidden;
            background: #000;
          }
          .gcscreen {
            position: absolute;
            left: 0;
            top: 0;
            width: 1366px;
            height: 768px;
            transform-origin: 0 0;
            transform: translate(${tx}px, ${ty}px) scale(${scale});
          }
          canvas {
            position: absolute;
            left: 0;
            top: 0;
            width: 1366px;
            height: 768px;
          }
          #noticeModal {
            display: none;
            position: fixed;
            inset: 0;
            background: rgba(0, 0, 0, 0.7);
            align-items: center;
            justify-content: center;
            z-index: 999;
          }
          #noticeModal.open {
            display: flex;
          }
        </style>
      </head>
      <body>
        <div class="gcscreen">
          <canvas width="1366" height="768"></canvas>
          ${coordHitZonesHtml}
          ${
            options.includeRoomDom
              ? `
            <div data-name="room_create_dlg_s6" style="display:none;">
              <div data-name="group_difficulty_button_3">
                ${hiddenDuplicateDomHtml}
              </div>
            </div>
            <div data-name="room_scene_s6">
              <div data-name="dungeon_panel">
                <div data-name="dungeon_sub_info_s6">
                  <div data-name="ui_prefab_difficulty_button_set.lua">
                    <div data-name="group_difficulty_button_3">
                      ${domButtonsHtml}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          `
              : ""
          }
        </div>
        <div id="noticeModal">
          <p>You must unlock the next difficulty first.</p>
          <button id="noticeConfirmBtn" type="button">Confirm</button>
        </div>
        <script>
          window.__roomDif = ${options.initialDif ?? 0};
          window.__clickLog = [];
          window.__hiddenClicks = 0;
          window.__modalDismissCount = 0;
          const refuseSet = new Set(${JSON.stringify(Array.from(refuseModalSet))});
          const lockedSet = new Set(${JSON.stringify(Array.from(lockedSet))});
          const delayMs = ${options.delayDifUpdateMs ?? 0};

          document.getElementById("noticeConfirmBtn").addEventListener("click", () => {
            window.__modalDismissCount += 1;
            document.getElementById("noticeModal").classList.remove("open");
          });

          document.addEventListener("click", (event) => {
            const target = event.target;
            if (!(target instanceof HTMLElement)) {
              return;
            }
            if (target.dataset.source === "hidden-create-dlg") {
              window.__hiddenClicks += 1;
              return;
            }
            const difAttr = target.dataset.dif;
            if (difAttr === undefined) {
              return;
            }
            const dif = Number(difAttr);
            window.__clickLog.push({
              dif,
              source: target.dataset.source || "canvas-zone",
              clientX: event.clientX,
              clientY: event.clientY,
            });
            if (lockedSet.has(dif) || refuseSet.has(dif)) {
              document.getElementById("noticeModal").classList.add("open");
              return;
            }
            if (delayMs > 0) {
              setTimeout(() => {
                window.__roomDif = dif;
              }, delayMs);
            } else {
              window.__roomDif = dif;
            }
          });
        </script>
      </body>
    </html>
  `;
}

function createBrowserBackedContext(
  page: Page,
  difficulty: DifficultyPreset,
  dungeon = "berkas",
): WorkflowExecutionContext {
  const getRoom = async (): Promise<RoomSnapshot> => {
    const dif = await page
      .evaluate(
        () => (window as unknown as { __roomDif: number }).__roomDif ?? 0,
      )
      .catch(() => 0);
    return {
      id: 101,
      dungeon,
      state: "waiting",
      max: 1,
      dif,
      currentChar: "lass",
      closed: [1, 2, 3, 4, 5],
      occupiedSlots: [0],
      totalSlots: 6,
    };
  };

  let cachedDif = 0;
  const refreshDifSync = () => {
    void page
      .evaluate(
        () => (window as unknown as { __roomDif: number }).__roomDif ?? 0,
      )
      .then((d) => {
        cachedDif = d;
      })
      .catch(() => {});
  };

  const buildSnapshot = (dif: number): GameStateSnapshot => ({
    url: GAME_LOBBY_URL,
    isInLobby: true,
    isInMatch: false,
    room: {
      id: 101,
      dungeon,
      state: "waiting",
      max: 1,
      dif,
      currentChar: "lass",
      closed: [1, 2, 3, 4, 5],
      occupiedSlots: [0],
      totalSlots: 6,
    },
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
    getSnapshot: () => {
      refreshDifSync();
      return buildSnapshot(cachedDif);
    },
    waitFor: async (
      predicate: (snap: GameStateSnapshot) => boolean,
      timeoutMs: number,
      isAborted: () => boolean,
      pollIntervalMs = 50,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (isAborted()) {
          return false;
        }
        const room = await getRoom();
        cachedDif = room.dif;
        if (predicate(buildSnapshot(cachedDif))) {
          return true;
        }
        await page.waitForTimeout(pollIntervalMs);
      }
      return false;
    },
  } as unknown as StateSensor;

  return {
    page,
    sensor,
    character: resolveCharacter("lass", KeymapPreset.Arrows),
    difficulty,
    runNumber: 1,
    isAborted: () => false,
  };
}

describe("Ticket 01: Difficulty selection across Electron 1280x720 and external letterbox 1280x633", () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
  });

  it("selects very-hard, heroic, and master via room DOM in Electron 1280x720 without false progressive fallback and ignores hidden room_create_dlg_s6 copies", async () => {
    for (const [preset, expectedDif] of [
      [DifficultyPreset.VeryHard, 2],
      [DifficultyPreset.Heroic, 3],
      [DifficultyPreset.Master, 4],
    ] as const) {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 720 },
      });
      try {
        await page.setContent(
          buildGameRoomHtml({
            viewportWidth: 1280,
            viewportHeight: 720,
            includeRoomDom: true,
            delayDifUpdateMs: 40,
          }),
        );

        const ctx = createBrowserBackedContext(page, preset);
        await configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas);

        const result = await page.evaluate(() => {
          const w = window as unknown as {
            __roomDif: number;
            __clickLog: Array<{ dif: number; source: string }>;
            __hiddenClicks: number;
          };
          return {
            dif: w.__roomDif,
            clicks: w.__clickLog,
            hiddenClicks: w.__hiddenClicks,
          };
        });

        assert.equal(result.dif, expectedDif);
        assert.equal(result.hiddenClicks, 0);
        assert.deepEqual(
          result.clicks.map((c) => c.dif),
          [expectedDif],
          `Expected a single direct click for ${preset} without fallback`,
        );
        assert.equal(result.clicks[0]?.source, "room");
      } finally {
        await page.close();
      }
    }
  });

  it("falls back to .gcscreen-calibrated coordinates in Electron 1280x720 when room DOM is unavailable", async () => {
    for (const [preset, expectedDif] of [
      [DifficultyPreset.VeryHard, 2],
      [DifficultyPreset.Heroic, 3],
      [DifficultyPreset.Master, 4],
    ] as const) {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 720 },
      });
      try {
        await page.setContent(
          buildGameRoomHtml({
            viewportWidth: 1280,
            viewportHeight: 720,
            includeRoomDom: false,
            delayDifUpdateMs: 30,
          }),
        );

        const ctx = createBrowserBackedContext(page, preset);
        await configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas);

        const result = await page.evaluate(() => {
          const w = window as unknown as {
            __roomDif: number;
            __clickLog: Array<{ dif: number; source: string }>;
          };
          return { dif: w.__roomDif, clicks: w.__clickLog };
        });

        assert.equal(
          result.dif,
          expectedDif,
          `Expected ${preset} (dif=${expectedDif}) via .gcscreen fallback in 1280x720`,
        );
        assert.deepEqual(
          result.clicks.map((c) => c.dif),
          [expectedDif],
        );
      } finally {
        await page.close();
      }
    }
  });

  it("selects very-hard, heroic, and master accurately in external browser letterbox 1280x633 (both DOM and .gcscreen fallback)", async () => {
    for (const includeRoomDom of [true, false]) {
      for (const [preset, expectedDif] of [
        [DifficultyPreset.VeryHard, 2],
        [DifficultyPreset.Heroic, 3],
        [DifficultyPreset.Master, 4],
      ] as const) {
        const page = await browser.newPage({
          viewport: { width: 1280, height: 633 },
        });
        try {
          await page.setContent(
            buildGameRoomHtml({
              viewportWidth: 1280,
              viewportHeight: 633,
              includeRoomDom,
            }),
          );

          const ctx = createBrowserBackedContext(page, preset);
          await configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas);

          const result = await page.evaluate(() => {
            const w = window as unknown as {
              __roomDif: number;
              __clickLog: Array<{ dif: number; source: string }>;
            };
            return { dif: w.__roomDif, clicks: w.__clickLog };
          });

          assert.equal(
            result.dif,
            expectedDif,
            `Expected ${preset} in 1280x633 letterbox (includeRoomDom=${includeRoomDom})`,
          );
          assert.deepEqual(
            result.clicks.map((c) => c.dif),
            [expectedDif],
          );
        } finally {
          await page.close();
        }
      }
    }
  });

  it("detects locked DOM buttons (aria-disabled='true' / .locked) and falls back progressively to highest unlocked difficulty", async () => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
    });
    try {
      await page.setContent(
        buildGameRoomHtml({
          viewportWidth: 1280,
          viewportHeight: 720,
          includeRoomDom: true,
          lockedDifs: [3, 4], // Heroic (.locked) and Master (aria-disabled="true") locked
        }),
      );

      const ctx = createBrowserBackedContext(page, DifficultyPreset.Master);
      await configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas);

      const result = await page.evaluate(() => {
        const w = window as unknown as {
          __roomDif: number;
          __clickLog: Array<{ dif: number }>;
        };
        return { dif: w.__roomDif, clicks: w.__clickLog };
      });

      assert.equal(result.dif, 2, "Should fall back to very-hard (dif=2)");
      assert.deepEqual(
        result.clicks.map((c) => c.dif),
        [2],
        "Should skip clicking locked buttons and directly click very-hard",
      );
    } finally {
      await page.close();
    }
  });

  for (const preset of [DifficultyPreset.Master, DifficultyPreset.AutoMaster]) {
    it(`does not downgrade when the game never confirms a lock (${preset})`, async () => {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 720 },
      });
      try {
        await page.setContent(
          buildGameRoomHtml({
            viewportWidth: 1280,
            viewportHeight: 720,
            includeRoomDom: false,
            delayDifUpdateMs: 60_000,
          }),
        );

        const ctx = createBrowserBackedContext(page, preset);
        await assert.rejects(
          configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas, {
            difficultyConfirmTimeoutMs: 100,
          }),
          /nao confirmada/,
        );

        const clickedDifs = await page.evaluate(() =>
          (
            window as unknown as { __clickLog: Array<{ dif: number }> }
          ).__clickLog.map((c) => c.dif),
        );
        assert.deepEqual(clickedDifs, [4, 4, 4]);
      } finally {
        await page.close();
      }
    });
  }

  it("does not treat unrelated 'OK' or 'notice' page text as a locked difficulty", async () => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
    });
    try {
      await page.setContent(
        buildGameRoomHtml({
          viewportWidth: 1280,
          viewportHeight: 720,
          includeRoomDom: false,
          delayDifUpdateMs: 60_000,
        }),
      );
      await page.evaluate(() => {
        const chat = document.createElement("div");
        chat.setAttribute("role", "button");
        chat.textContent = "Notice / aviso: look, ok";
        chat.style.cssText = "position:fixed;left:0;top:0;z-index:998;";
        document.body.prepend(chat);
      });

      const ctx = createBrowserBackedContext(page, DifficultyPreset.Master);
      await assert.rejects(
        configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas, {
          difficultyConfirmTimeoutMs: 100,
        }),
        /nao confirmada/,
      );
    } finally {
      await page.close();
    }
  });

  it("dismisses the game's unlock notice modal and falls back when a coordinate click hits a genuinely locked difficulty", async () => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 633 },
    });
    try {
      await page.setContent(
        buildGameRoomHtml({
          viewportWidth: 1280,
          viewportHeight: 633,
          includeRoomDom: false,
          refuseDifsWithModal: [4], // Master locked server-side, Heroic unlocked
        }),
      );

      const ctx = createBrowserBackedContext(page, DifficultyPreset.Master);
      await configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas);

      const result = await page.evaluate(() => {
        const w = window as unknown as {
          __roomDif: number;
          __modalDismissCount: number;
          __clickLog: Array<{ dif: number }>;
        };
        return {
          dif: w.__roomDif,
          modalDismissCount: w.__modalDismissCount,
          clicks: w.__clickLog,
        };
      });

      assert.equal(result.dif, 3, "Should fall back to heroic (dif=3)");
      assert.ok(
        result.modalDismissCount >= 1,
        "Expected notice modal Confirm button to be clicked",
      );
      assert.deepEqual(
        result.clicks.map((c) => c.dif),
        [4, 3],
      );
    } finally {
      await page.close();
    }
  });

  it("handles AutoMaster and AutoHeroic presets using DOM-first + .gcscreen fallback", async () => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
    });
    try {
      await page.setContent(
        buildGameRoomHtml({
          viewportWidth: 1280,
          viewportHeight: 720,
          includeRoomDom: true,
          lockedDifs: [4],
        }),
      );

      const ctx = createBrowserBackedContext(page, DifficultyPreset.AutoMaster);
      await configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas);

      const domResult = await page.evaluate(() => {
        const w = window as unknown as {
          __roomDif: number;
          __clickLog: Array<{ dif: number }>;
        };
        return { dif: w.__roomDif, clicks: w.__clickLog };
      });
      assert.equal(domResult.dif, 3);
      assert.deepEqual(
        domResult.clicks.map((c) => c.dif),
        [3],
      );
    } finally {
      await page.close();
    }

    // Also verify AutoHeroic over <canvas>-only fallback when .gcscreen is absent under PageScaleFactor 1.25x
    const scaledPage = await browser.newPage({
      viewport: { width: 1600, height: 900 },
    });
    try {
      const cdp = await scaledPage.context().newCDPSession(scaledPage);
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.25 });

      await scaledPage.setContent(`
        <!doctype html>
        <html>
          <body style="margin:0;width:1280px;height:720px;position:relative;overflow:hidden;">
            <canvas width="1280" height="720" style="position:absolute;left:0;top:0;width:1280px;height:720px;"></canvas>
            <div data-dif="3" style="position:absolute;left:${Math.round((1233 / 1366) * 1280) - 20}px;top:${Math.round((397 / 768) * 720) - 18}px;width:40px;height:36px;"></div>
            <script>
              window.__roomDif = 0;
              document.addEventListener("click", (e) => {
                if (e.target instanceof HTMLElement && e.target.dataset.dif) {
                  window.__roomDif = Number(e.target.dataset.dif);
                }
              });
            </script>
          </body>
        </html>
      `);

      const ctx = createBrowserBackedContext(
        scaledPage,
        DifficultyPreset.AutoHeroic,
      );
      await configureRoomBeforeStart(ctx, "Berkas", WorkflowName.Berkas);
      const dif = await scaledPage.evaluate(
        () => (window as unknown as { __roomDif: number }).__roomDif,
      );
      assert.equal(dif, 3);
    } finally {
      await scaledPage.close();
    }
  });

  it("passes this.name to configureRoomBeforeStart across Berkas, Altar, and Furnace workflows and normalizes Master on TrialForest", async () => {
    for (const file of [
      "src/workflows/berkas-workflow.ts",
      "src/workflows/altar-workflow.ts",
      "src/workflows/furnace-workflow.ts",
    ]) {
      const source = await fs.readFile(path.resolve(process.cwd(), file), "utf-8");
      assert.match(
        source,
        /prepareAndStartMatchIfNeeded\(\s*ctx\s*,\s*LABEL\s*,\s*this\.name\s*,?\s*\)/,
        `Expected ${file} to forward this.name to the room configuration`,
      );
    }

    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
    });
    try {
      await page.setContent(
        buildGameRoomHtml({
          viewportWidth: 1280,
          viewportHeight: 720,
          includeRoomDom: true,
        }),
      );
      const ctx = createBrowserBackedContext(
        page,
        DifficultyPreset.Master,
        "trialforest",
      );
      await configureRoomBeforeStart(
        ctx,
        "Floresta do Desafio",
        WorkflowName.TrialForest,
      );
      const dif = await page.evaluate(
        () => (window as unknown as { __roomDif: number }).__roomDif,
      );
      assert.equal(
        dif,
        3,
        "TrialForest should normalize Master down to Heroic (dif=3)",
      );
    } finally {
      await page.close();
    }
  });
});
