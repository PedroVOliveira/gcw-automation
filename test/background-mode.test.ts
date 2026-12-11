import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BackgroundModeController,
  type BackgroundModeShell,
} from "../src/desktop/background-mode.js";
import {
  GameViewController,
  type GameViewAdapter,
} from "../src/desktop/game-view-controller.js";

const HOST_CHECK_DEADLINE_MS = 10_000;

function createFakeDesktop(options: {
  readonly muted: boolean;
  readonly hasTray?: boolean;
}) {
  const screen = { panel: "visible", tray: false };
  const desktop = { hasTray: options.hasTray ?? true };
  const game = { muted: false };
  const shell: BackgroundModeShell = {
    hasTray: () => desktop.hasTray,
    showTray: () => {
      screen.tray = true;
    },
    removeTray: () => {
      screen.tray = false;
    },
    hidePanel: () => {
      screen.panel = "hidden";
    },
    showPanel: () => {
      screen.panel = "visible";
    },
    minimizePanel: () => {
      screen.panel = "minimized";
    },
  };
  const gameView = new GameViewController(
    {
      setAudioMuted: (muted: boolean) => {
        game.muted = muted;
      },
    } as unknown as GameViewAdapter,
    { isDevMode: false },
  );
  gameView.setAudio({ volume: 40, muted: options.muted });
  return {
    screen,
    desktop,
    game,
    gameView,
    controller: new BackgroundModeController(shell, gameView),
  };
}

describe("Modo Segundo Plano", () => {
  it("swaps the panel for the tray icon and back", () => {
    const { screen, controller } = createFakeDesktop({ muted: false });

    controller.enter();
    assert.deepEqual(screen, { panel: "hidden", tray: true });

    controller.openPanel();
    assert.deepEqual(screen, { panel: "visible", tray: false });
  });

  it("silences the game and restores the previous audio on the way out", () => {
    for (const muted of [false, true]) {
      const { game, gameView, controller } = createFakeDesktop({ muted });

      controller.enter();
      controller.enter();
      assert.equal(game.muted, true);

      controller.exit();
      assert.equal(game.muted, muted);
      assert.deepEqual(gameView.getAudioState(), { volume: 40, muted });
    }
  });

  it("does nothing when leaving a mode it is not in", () => {
    const { screen, game, controller } = createFakeDesktop({ muted: true });
    screen.panel = "hidden";

    controller.exit();

    assert.equal(screen.panel, "hidden");
    assert.equal(game.muted, true);
  });

  it("brings a minimized panel back when asked to open it", () => {
    const { screen, controller } = createFakeDesktop({ muted: false });
    screen.panel = "minimized";

    controller.openPanel();

    assert.equal(screen.panel, "visible");
  });

  it("brings the panel back if the tray host disappears", (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { screen, desktop, game, controller } = createFakeDesktop({
      muted: false,
    });
    controller.enter();

    t.mock.timers.tick(HOST_CHECK_DEADLINE_MS);
    assert.deepEqual(screen, { panel: "hidden", tray: true });

    desktop.hasTray = false;
    t.mock.timers.tick(HOST_CHECK_DEADLINE_MS);

    assert.deepEqual(screen, { panel: "visible", tray: false });
    assert.equal(controller.isActive, false);
    assert.equal(game.muted, false);
  });

  it("only minimizes where there is no tray to come back from", () => {
    const { screen, game, controller } = createFakeDesktop({
      muted: false,
      hasTray: false,
    });

    controller.enter();

    assert.deepEqual(screen, { panel: "minimized", tray: false });
    assert.equal(controller.isActive, false);
    assert.equal(game.muted, false);
  });
});
