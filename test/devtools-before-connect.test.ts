import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  GameViewController,
  type GameViewAdapter,
} from "../src/desktop/game-view-controller.js";
import { createUiApp } from "../src/ui/server.js";

describe("DevTools do Jogo and the automation connection", () => {
  it("closes DevTools through the view and reports whether one was open", async () => {
    let isOpen = true;
    const view = {
      closeDevTools: async () => {
        const wasOpen = isOpen;
        isOpen = false;
        return wasOpen;
      },
    } as unknown as GameViewAdapter;
    const controller = new GameViewController(view, { isDevMode: true });

    assert.equal(await controller.closeDevTools(), true);
    assert.equal(await controller.closeDevTools(), false);
  });

  it("runs the cleanup before connecting to the game browser", async () => {
    const calls: string[] = [];
    let connected: () => void = () => {};
    const attempted = new Promise<void>((resolve) => {
      connected = resolve;
    });
    const app = createUiApp({
      dataDir: await fs.mkdtemp(path.join(os.tmpdir(), "gcw-devtools-")),
      isPackaged: true,
      beforeBrowserConnect: async () => {
        calls.push("cleanup");
      },
      openBrowserSession: async () => {
        calls.push("connect");
        connected();
        throw new Error("end of test session");
      },
    });
    const server = http.createServer((req, res) => {
      void app.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      await fetch(`http://127.0.0.1:${port}/api/start`, {
        method: "POST",
        body: JSON.stringify({
          workflow: "berkas",
          characterId: "lass",
          difficulty: "heroic",
          maxRuns: 1,
          retries: 0,
          infinite: false,
          stopOnFailure: false,
        }),
      });
      await attempted;

      assert.deepEqual(calls, ["cleanup", "connect"]);
    } finally {
      server.closeAllConnections();
      server.close();
      await app.close();
    }
  });
});
