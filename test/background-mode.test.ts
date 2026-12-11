import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BackgroundModeController,
  type BackgroundModeWindows,
} from "../src/desktop/background-mode.js";
import {
  GameViewController,
  type GameViewAdapter,
} from "../src/desktop/game-view-controller.js";

function createFakeDesktop(options: { readonly muted: boolean }) {
  const screen = { panel: true, mini: false, focused: "panel" };
  const game = { muted: false };
  const windows: BackgroundModeWindows = {
    openMiniWindow: () => {
      screen.mini = true;
    },
    closeMiniWindow: () => {
      screen.mini = false;
    },
    hidePanel: () => {
      screen.panel = false;
    },
    showPanel: () => {
      screen.panel = true;
      screen.focused = "panel";
    },
    focusMiniWindow: () => {
      screen.focused = "mini";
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
    game,
    gameView,
    controller: new BackgroundModeController(windows, gameView),
  };
}

describe("Modo Segundo Plano", () => {
  it("swaps the panel for the Mini Janela and back", () => {
    const { screen, controller } = createFakeDesktop({ muted: false });

    controller.enter();
    assert.deepEqual([screen.panel, screen.mini], [false, true]);

    controller.exit();
    assert.deepEqual([screen.panel, screen.mini], [true, false]);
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
    screen.panel = false;

    controller.exit();

    assert.equal(screen.panel, false);
    assert.equal(game.muted, true);
  });

  it("focuses whichever window is current", () => {
    const { screen, controller } = createFakeDesktop({ muted: false });

    controller.focusCurrentWindow();
    assert.equal(screen.focused, "panel");

    controller.enter();
    controller.focusCurrentWindow();
    assert.equal(screen.focused, "mini");
  });
});
