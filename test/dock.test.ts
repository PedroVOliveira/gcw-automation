import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createDock } from "../src/desktop/dock.js";

const ELECTRON_HIDE_IGNORE_MS = 1_000;

// Mirrors Electron on macOS: showing resets the icon of an unpackaged app, and
// hide() does nothing for a second after show().
function createFakeApp(options: { isPackaged: boolean }) {
  const state = { visible: true, icon: "bundle" };
  let shownAt = Number.NEGATIVE_INFINITY;
  return {
    state,
    app: {
      isPackaged: options.isPackaged,
      dock: {
        async show(): Promise<void> {
          shownAt = Date.now();
          await Promise.resolve();
          state.visible = true;
          state.icon = "bundle";
        },
        hide(): void {
          if (Date.now() - shownAt < ELECTRON_HIDE_IGNORE_MS) {
            return;
          }
          state.visible = false;
        },
        setIcon(iconPath: string): void {
          state.icon = path.basename(iconPath);
        },
      },
    },
  };
}

const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

describe("Dock", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it("puts the app icon back once shown when unpackaged", async () => {
    const fake = createFakeApp({ isPackaged: false });

    createDock(fake.app).show();
    await settle();

    assert.equal(fake.state.icon, "icon.png");
  });

  it("leaves the bundle icon when packaged", async () => {
    const fake = createFakeApp({ isPackaged: true });

    createDock(fake.app).show();
    await settle();

    assert.equal(fake.state.icon, "bundle");
  });

  it("hides at once when it was not just shown", () => {
    const fake = createFakeApp({ isPackaged: true });

    createDock(fake.app).hide();

    assert.equal(fake.state.visible, false);
  });

  it("still hides when asked right after being shown", async () => {
    const fake = createFakeApp({ isPackaged: true });
    const dock = createDock(fake.app);

    dock.show();
    await settle();
    mock.timers.tick(200);
    dock.hide();
    mock.timers.tick(ELECTRON_HIDE_IGNORE_MS);

    assert.equal(fake.state.visible, false);
  });

  it("stays visible if shown again before a delayed hide", async () => {
    const fake = createFakeApp({ isPackaged: true });
    const dock = createDock(fake.app);

    dock.show();
    dock.hide();
    dock.show();
    await settle();
    mock.timers.tick(ELECTRON_HIDE_IGNORE_MS * 2);

    assert.equal(fake.state.visible, true);
  });

  it("does nothing where there is no Dock", () => {
    const dock = createDock({ isPackaged: false });

    dock.show();
    dock.hide();
  });
});
