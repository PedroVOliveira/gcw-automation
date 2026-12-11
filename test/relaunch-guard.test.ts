import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createRelaunchGuard,
  type SingleInstanceApp,
} from "../src/desktop/relaunch-guard.js";

type SecondInstanceListener = Parameters<SingleInstanceApp["on"]>[1];

interface FakeProcess {
  listeners: SecondInstanceListener[];
}

/** Electron's single-instance lock, shared by every process of one machine. */
function createFakeMachine() {
  let holder: FakeProcess | null = null;

  function launch() {
    const instance: FakeProcess = { listeners: [] };
    const app: SingleInstanceApp = {
      requestSingleInstanceLock(request): boolean {
        if (holder && holder !== instance) {
          for (const listener of holder.listeners) {
            listener({}, [], "", request);
          }
          return false;
        }
        holder = instance;
        return true;
      },
      releaseSingleInstanceLock(): void {
        if (holder === instance) {
          holder = null;
        }
      },
      on(_event, listener): void {
        instance.listeners.push(listener);
      },
    };
    let panelOpenings = 0;
    const guard = createRelaunchGuard(app, () => {
      panelOpenings += 1;
    });
    return {
      guard,
      starts: guard.claimLaunch(),
      panelOpenings: () => panelOpenings,
    };
  }

  return { launch };
}

describe("relaunching the app", () => {
  it("starts another instance as usual outside the Modo Segundo Plano", () => {
    const machine = createFakeMachine();
    const first = machine.launch();
    const second = machine.launch();

    assert.equal(second.starts, true);
    assert.equal(first.panelOpenings(), 0);
  });

  it("opens the hidden panel instead of starting again", () => {
    const machine = createFakeMachine();
    const first = machine.launch();
    first.guard.hold();

    const second = machine.launch();

    assert.equal(second.starts, false);
    assert.equal(first.panelOpenings(), 1);
  });

  it("goes back to starting instances once the mode is left", () => {
    const machine = createFakeMachine();
    const first = machine.launch();
    first.guard.hold();
    first.guard.release();

    assert.equal(machine.launch().starts, true);
    assert.equal(first.panelOpenings(), 0);
  });

  it("keeps a hidden panel hidden when another instance enters the mode", () => {
    const machine = createFakeMachine();
    const first = machine.launch();
    const second = machine.launch();
    first.guard.hold();

    second.guard.hold();

    assert.equal(first.panelOpenings(), 0);
  });
});
