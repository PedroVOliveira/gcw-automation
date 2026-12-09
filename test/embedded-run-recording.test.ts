import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  connectEmbeddedGameBrowser,
  openGameBrowserSession,
  type CdpConnector,
  type PersistentGameSession,
} from "../src/core/browser.js";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  RunOutcome,
  WorkflowName,
} from "../src/core/constants.js";
import type { SingleRunResult, Workflow } from "../src/core/domain.js";
import { updateUserSettings } from "../src/core/user-settings.js";
import { TELEMETRY_BINDING_NAME } from "../src/recorder/browser-telemetry-script.js";
import { SessionRecorder } from "../src/recorder/session-recorder.js";
import { createUiApp, type UiApp } from "../src/ui/server.js";

interface FakeRecordingSurface {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly emitter: EventEmitter;
  readonly counts: {
    exposeBindingCalls: number;
    addInitScriptCalls: number;
    evaluateScripts: string[];
    tracingStarts: number;
    tracingStops: number;
    contextClose: number;
    pageClose: number;
  };
  readonly emitClientTelemetry: (message: {
    type: string;
    payload: Record<string, unknown>;
    clientTimestamp: number;
  }) => Promise<void>;
}

function createFakeRecordingSurface(options?: {
  pageUrl?: string;
  preRegisteredBinding?: boolean;
}): FakeRecordingSurface {
  const emitter = new EventEmitter();
  const counts = {
    exposeBindingCalls: 0,
    addInitScriptCalls: 0,
    evaluateScripts: [] as string[],
    tracingStarts: 0,
    tracingStops: 0,
    contextClose: 0,
    pageClose: 0,
  };

  let registeredBinding:
    | ((source: unknown, message: { type: string; payload: Record<string, unknown>; clientTimestamp: number }) => unknown)
    | null = options?.preRegisteredBinding ? () => {} : null;

  const pageUrl = options?.pageUrl ?? GAME_LOBBY_URL;
  const mainFrame = { url: () => pageUrl };

  const context = {
    tracing: {
      start: async () => {
        counts.tracingStarts += 1;
      },
      stop: async (opts?: { path?: string }) => {
        counts.tracingStops += 1;
        if (opts?.path) {
          await fs.writeFile(opts.path, Buffer.from("fake-trace"));
        }
      },
    },
    exposeBinding: async (
      name: string,
      callback: (
        source: unknown,
        message: { type: string; payload: Record<string, unknown>; clientTimestamp: number },
      ) => unknown,
    ) => {
      counts.exposeBindingCalls += 1;
      if (name === TELEMETRY_BINDING_NAME && registeredBinding !== null) {
        throw new Error(`Function "${name}" has been already registered`);
      }
      registeredBinding = callback;
    },
    addInitScript: async () => {
      counts.addInitScriptCalls += 1;
    },
    close: async () => {
      counts.contextClose += 1;
    },
  } as unknown as BrowserContext;

  const page = {
    url: () => pageUrl,
    isClosed: () => false,
    mainFrame: () => mainFrame,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return page;
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener);
      return page;
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.once(event, listener);
      return page;
    },
    evaluate: async (fnOrScript: unknown) => {
      if (typeof fnOrScript === "string") {
        counts.evaluateScripts.push(fnOrScript);
        return undefined;
      }
      return {
        url: pageUrl,
        title: "Grand Chase Web",
        canvases: [],
        interactiveCount: 0,
        interactive: [],
      };
    },
    screenshot: async (opts?: { path?: string }) => {
      if (opts?.path) {
        await fs.writeFile(opts.path, Buffer.from("fake-png"));
      }
      return Buffer.from("fake-png");
    },
    close: async () => {
      counts.pageClose += 1;
    },
  } as unknown as Page;

  return {
    context,
    page,
    emitter,
    counts,
    emitClientTelemetry: async (message) => {
      if (registeredBinding) {
        await registeredBinding({}, message);
      }
    },
  };
}

describe("Ticket 06: SessionRecorder on always-open embedded WebContentsView", () => {
  it("supports repeated start/stop cycles on the same context/page with idempotent binding, immediate telemetry injection, and full listener cleanup", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t06-rec-"));

    try {
      const surface = createFakeRecordingSurface();

      // Recording #1
      const recorder1 = new SessionRecorder(surface.context, surface.page, {
        workflow: "berkas",
        character: "lass",
        startUrl: GAME_LOBBY_URL,
        screenshotIntervalMs: 60_000,
        recordingsDir: tempDir,
      });

      await recorder1.start();

      // Immediate telemetry script must be injected into the already-loaded page
      assert.equal(
        surface.counts.evaluateScripts.some((s) =>
          s.includes(TELEMETRY_BINDING_NAME),
        ),
        true,
        "expected telemetry script to be evaluated immediately on already-loaded page",
      );

      await surface.emitClientTelemetry({
        type: "keydown",
        payload: { key: "z", code: "KeyZ" },
        clientTimestamp: Date.now(),
      });

      const meta1 = await recorder1.stop();
      assert.ok(meta1.eventCount >= 1);

      // All page listeners must be detached after stop()
      for (const eventName of [
        "framenavigated",
        "request",
        "response",
        "websocket",
        "console",
        "pageerror",
      ]) {
        assert.equal(
          surface.emitter.listenerCount(eventName),
          0,
          `expected 0 '${eventName}' listeners after stop()`,
        );
      }

      // Wait 2ms so directory timestamp differs
      await new Promise((r) => setTimeout(r, 2));

      // Recording #2 on the EXACT SAME always-open context & page
      const recorder2 = new SessionRecorder(surface.context, surface.page, {
        workflow: "berkas",
        character: "lass",
        startUrl: GAME_LOBBY_URL,
        screenshotIntervalMs: 60_000,
        recordingsDir: tempDir,
      });

      // Must NOT throw "Function __gcwRecordEvent has been already registered"
      await recorder2.start();

      assert.equal(
        surface.counts.exposeBindingCalls,
        1,
        "exposeBinding should only be registered once per BrowserContext",
      );
      assert.equal(
        surface.counts.addInitScriptCalls,
        1,
        "addInitScript should only be registered once per BrowserContext",
      );

      await surface.emitClientTelemetry({
        type: "keydown",
        payload: { key: "x", code: "KeyX" },
        clientTimestamp: Date.now(),
      });

      const meta2 = await recorder2.stop();
      assert.ok(meta2.eventCount >= 1);

      // Verify recording #1 got KeyZ and recording #2 got KeyX
      const events1 = await fs.readFile(
        path.join(recorder1.getOutputDir(), "events.jsonl"),
        "utf-8",
      );
      const events2 = await fs.readFile(
        path.join(recorder2.getOutputDir(), "events.jsonl"),
        "utf-8",
      );
      assert.match(events1, /KeyZ/);
      assert.doesNotMatch(events1, /KeyX/);
      assert.match(events2, /KeyX/);
      assert.doesNotMatch(events2, /KeyZ/);

      // All page listeners detached again after recording #2
      for (const eventName of [
        "framenavigated",
        "request",
        "response",
        "websocket",
        "console",
        "pageerror",
      ]) {
        assert.equal(
          surface.emitter.listenerCount(eventName),
          0,
          `expected 0 '${eventName}' listeners after 2nd stop()`,
        );
      }

      // Embedded context and page were never closed
      assert.equal(surface.counts.contextClose, 0);
      assert.equal(surface.counts.pageClose, 0);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("handles already-registered binding gracefully when reconnecting via a fresh CDP BrowserContext", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t06-cdp-rec-"));

    try {
      const surface = createFakeRecordingSurface({ preRegisteredBinding: true });
      const recorder = new SessionRecorder(surface.context, surface.page, {
        workflow: "berkas",
        character: "lass",
        startUrl: GAME_LOBBY_URL,
        screenshotIntervalMs: 60_000,
        recordingsDir: tempDir,
      });

      await recorder.start();
      const metadata = await recorder.stop();

      const savedMeta = JSON.parse(
        await fs.readFile(
          path.join(recorder.getOutputDir(), "metadata.json"),
          "utf-8",
        ),
      ) as { workflow: string; character: string };
      assert.equal(savedMeta.workflow, "berkas");
      assert.equal(savedMeta.character, "lass");
      assert.equal(metadata.workflow, "berkas");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("routes browser events to the active SessionRecorder across two separate CDP BrowserContext instances sharing the same page runtime", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t06-cdp-rebind-"));

    try {
      // Simulate a single always-open Chromium WebContentsView runtime shared by two
      // sequential Playwright connectOverCDP() connections (each yielding a new BrowserContext).
      const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
      const sharedWindow: Record<string, unknown> = {
        addEventListener: (
          type: string,
          handler: (event: Record<string, unknown>) => void,
        ) => {
          const list = listeners.get(type) ?? [];
          list.push(handler);
          listeners.set(type, list);
        },
      };

      const dispatchWindowEvent = (type: string, event: Record<string, unknown>) => {
        for (const handler of listeners.get(type) ?? []) {
          handler(event);
        }
      };

      const createCdpConnection = () => {
        const emitter = new EventEmitter();
        const mainFrame = { url: () => GAME_LOBBY_URL };
        const context = {
          tracing: {
            start: async () => {},
            stop: async (opts?: { path?: string }) => {
              if (opts?.path) {
                await fs.writeFile(opts.path, Buffer.from("fake-trace"));
              }
            },
          },
          exposeBinding: async (
            name: string,
            callback: (source: unknown, message: unknown) => unknown,
          ) => {
            if (typeof sharedWindow[name] === "function") {
              throw new Error(`Function "${name}" has been already registered`);
            }
            sharedWindow[name] = (message: unknown) =>
              Promise.resolve(callback({}, message));
          },
          addInitScript: async () => {},
          close: async () => {},
        } as unknown as BrowserContext;

        const page = {
          url: () => GAME_LOBBY_URL,
          isClosed: () => false,
          mainFrame: () => mainFrame,
          on: (event: string, listener: (...args: unknown[]) => void) => {
            emitter.on(event, listener);
            return page;
          },
          off: (event: string, listener: (...args: unknown[]) => void) => {
            emitter.off(event, listener);
            return page;
          },
          once: (event: string, listener: (...args: unknown[]) => void) => {
            emitter.once(event, listener);
            return page;
          },
          evaluate: async (fnOrScript: unknown, arg?: unknown) => {
            if (typeof fnOrScript === "string") {
              // Execute the telemetry script against our shared window runtime
              const runner = new Function("window", "Element", fnOrScript);
              runner(sharedWindow, class FakeElement {});
              return undefined;
            }
            if (typeof fnOrScript === "function") {
              // Handle stop() cleanup or DOM snapshot evaluation
              const fnSrc = fnOrScript.toString();
              if (fnSrc.includes("__gcwActiveRecordBinding")) {
                const cleanupRunner = new Function(
                  "window",
                  "arg",
                  `return (${fnSrc})(arg);`,
                );
                return cleanupRunner(sharedWindow, arg);
              }
            }
            return {
              url: GAME_LOBBY_URL,
              title: "Grand Chase Web",
              canvases: [],
              interactiveCount: 0,
              interactive: [],
            };
          },
          screenshot: async (opts?: { path?: string }) => {
            if (opts?.path) {
              await fs.writeFile(opts.path, Buffer.from("fake-png"));
            }
            return Buffer.from("fake-png");
          },
          close: async () => {},
        } as unknown as Page;

        return { context, page };
      };

      // First CDP connection & recording
      const conn1 = createCdpConnection();
      const recorder1 = new SessionRecorder(conn1.context, conn1.page, {
        workflow: "berkas",
        character: "lass",
        startUrl: GAME_LOBBY_URL,
        screenshotIntervalMs: 60_000,
        recordingsDir: tempDir,
      });

      await recorder1.start();
      dispatchWindowEvent("keydown", { repeat: false, key: "a", code: "KeyA", target: null });
      await recorder1.stop();

      // Events fired while idle between recordings must not be recorded by either recorder
      dispatchWindowEvent("keydown", { repeat: false, key: "q", code: "KeyQ", target: null });

      await new Promise((r) => setTimeout(r, 2));

      // Second fresh CDP connection (brand new BrowserContext on the SAME page runtime)
      const conn2 = createCdpConnection();
      const recorder2 = new SessionRecorder(conn2.context, conn2.page, {
        workflow: "berkas",
        character: "lass",
        startUrl: GAME_LOBBY_URL,
        screenshotIntervalMs: 60_000,
        recordingsDir: tempDir,
      });

      await recorder2.start();
      dispatchWindowEvent("keydown", { repeat: false, key: "b", code: "KeyB", target: null });
      await recorder2.stop();

      const events1 = await fs.readFile(
        path.join(recorder1.getOutputDir(), "events.jsonl"),
        "utf-8",
      );
      const events2 = await fs.readFile(
        path.join(recorder2.getOutputDir(), "events.jsonl"),
        "utf-8",
      );

      assert.match(events1, /KeyA/, "expected first recorder to receive KeyA");
      assert.doesNotMatch(events1, /KeyQ|KeyB/);
      assert.match(
        events2,
        /KeyB/,
        "expected second recorder on fresh CDP BrowserContext to receive KeyB",
      );
      assert.doesNotMatch(events2, /KeyA|KeyQ/);
      assert.equal(
        listeners.get("keydown")?.length,
        1,
        "telemetry listeners should only be installed once on the page runtime",
      );
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

async function dispatchRequest(
  app: UiApp,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: Buffer }> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const req = Readable.from(
    payload ? [Buffer.from(payload, "utf-8")] : [],
  ) as unknown as IncomingMessage;
  req.method = method;
  req.url = urlPath;

  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return this;
    },
  } as unknown as ServerResponse;

  await app.handleRequest(req, res);
  return { status, body: Buffer.concat(chunks) };
}

interface SseEvent {
  readonly kind: string;
  readonly [key: string]: unknown;
}

async function openSseStream(app: UiApp): Promise<{
  readonly mark: () => number;
  readonly waitForEvent: (
    predicate: (event: SseEvent) => boolean,
    fromIndex?: number,
    timeoutMs?: number,
  ) => Promise<SseEvent>;
  readonly disconnect: () => void;
}> {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = "GET";
  req.url = "/api/events";

  const events: SseEvent[] = [];
  const waiters: Array<{
    predicate: (event: SseEvent) => boolean;
    resolve: (event: SseEvent) => void;
  }> = [];

  const res = {
    writeHead() {
      return this;
    },
    write(chunk: string | Buffer) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : chunk;
      for (const line of text.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const parsed = JSON.parse(line.slice(6)) as SseEvent;
        events.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const waiter = waiters[i]!;
          if (waiter.predicate(parsed)) {
            waiters.splice(i, 1);
            waiter.resolve(parsed);
          }
        }
      }
      return true;
    },
    end() {
      return this;
    },
  } as unknown as ServerResponse;

  await app.handleRequest(req, res);

  return {
    mark: () => events.length,
    waitForEvent(predicate, fromIndex = 0, timeoutMs = 4_000) {
      for (let i = fromIndex; i < events.length; i += 1) {
        const candidate = events[i]!;
        if (predicate(candidate)) {
          return Promise.resolve(candidate);
        }
      }
      return new Promise<SseEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE event (${timeoutMs}ms)`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (ev) => {
            clearTimeout(timer);
            resolve(ev);
          },
        });
      });
    },
    disconnect() {
      req.emit("close");
    },
  };
}

function createFakeEmbeddedCdpRecorderHarness(pageUrl = GAME_LOBBY_URL) {
  const surface = createFakeRecordingSurface({ pageUrl });
  const counts = {
    connectCalls: [] as string[],
    browserClose: 0,
    gotoCalls: [] as string[],
  };

  const dashboardPage = {
    url: () => "http://127.0.0.1:4173/",
    context: () => surface.context,
  } as unknown as Page;

  const gamePageObj = surface.page as unknown as Record<string, unknown>;
  gamePageObj.context = () => surface.context;
  gamePageObj.goto = async (url: string) => {
    counts.gotoCalls.push(url);
    return null;
  };

  const ctxObj = surface.context as unknown as Record<string, unknown>;
  ctxObj.pages = () => [dashboardPage, surface.page];

  const browser = {
    contexts: () => [surface.context],
    close: async () => {
      counts.browserClose += 1;
    },
  } as unknown as Browser;

  const connector: CdpConnector = {
    connectOverCDP: async (endpointURL: string) => {
      counts.connectCalls.push(endpointURL);
      return browser;
    },
  };

  return { surface, connector, counts };
}

describe("Ticket 06: Embedded CDP RunRecording via UI Server (devMode)", () => {
  it("records directly on the embedded WebContentsView via CDP across repeated start/stop cycles, saves artifacts, and disconnects without closing or reloading the game view", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t06-srv-"));
    const harness = createFakeEmbeddedCdpRecorderHarness(
      "https://game.grandchaseweb.com.br/lobby.html",
    );

    const app = createUiApp({
      dataDir: tempDir,
      isPackaged: false,
      openBrowserSession: () =>
        connectEmbeddedGameBrowser("http://127.0.0.1:9229", {
          connector: harness.connector,
        }),
    });

    const sse = await openSseStream(app);

    try {
      // Cycle 1
      let mark = sse.mark();
      const recRes1 = await dispatchRequest(app, "POST", "/api/record", {
        workflow: "berkas",
        character: "lass",
      });
      assert.equal(recRes1.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "recording",
        mark,
      );

      // Give startRecording a tick to finish initial snapshot & register stop callback
      await new Promise((r) => setTimeout(r, 25));

      await harness.surface.emitClientTelemetry({
        type: "keydown",
        payload: { key: "a", code: "KeyA" },
        clientTimestamp: Date.now(),
      });

      mark = sse.mark();
      const stopRes1 = await dispatchRequest(app, "POST", "/api/stop");
      assert.equal(stopRes1.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        mark,
      );

      assert.deepEqual(harness.counts.connectCalls, ["http://127.0.0.1:9229"]);
      assert.equal(
        harness.counts.gotoCalls.length,
        0,
        "embedded game view already on game origin should not be forced to reload via goto()",
      );
      assert.equal(harness.counts.browserClose, 1, "CDP client should disconnect on stop");
      assert.equal(harness.surface.counts.contextClose, 0, "embedded context must stay open");
      assert.equal(harness.surface.counts.pageClose, 0, "embedded page must stay open");
      assert.equal(
        harness.surface.emitter.listenerCount("close"),
        0,
        "page close listener should be cleaned up on stop",
      );

      // Cycle 2 on the exact same always-open WebContentsView
      await new Promise((r) => setTimeout(r, 5));
      mark = sse.mark();
      const recRes2 = await dispatchRequest(app, "POST", "/api/record", {
        workflow: "altar",
        character: "arme",
      });
      assert.equal(recRes2.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "recording",
        mark,
      );
      await new Promise((r) => setTimeout(r, 25));

      await harness.surface.emitClientTelemetry({
        type: "keydown",
        payload: { key: "s", code: "KeyS" },
        clientTimestamp: Date.now(),
      });

      mark = sse.mark();
      const stopRes2 = await dispatchRequest(app, "POST", "/api/stop");
      assert.equal(stopRes2.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        mark,
      );

      assert.equal(harness.counts.connectCalls.length, 2);
      assert.equal(harness.counts.browserClose, 2);
      assert.equal(harness.surface.counts.contextClose, 0);
      assert.equal(harness.surface.counts.pageClose, 0);
      assert.equal(harness.surface.emitter.listenerCount("close"), 0);

      // Both recording artifacts saved under tempDir/recordings
      const recordingsRoot = path.join(tempDir, "recordings");
      const dirs = (await fs.readdir(recordingsRoot)).sort();
      assert.equal(dirs.length, 2, `expected 2 recording dirs, got: ${dirs.join(", ")}`);

      const metas = await Promise.all(
        dirs.map(async (d) =>
          JSON.parse(
            await fs.readFile(path.join(recordingsRoot, d, "metadata.json"), "utf-8"),
          ) as { workflow: string; character: string },
        ),
      );
      assert.ok(metas.some((m) => m.workflow === "berkas" && m.character === "lass"));
      assert.ok(metas.some((m) => m.workflow === "altar" && m.character === "arme"));
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("recovers cleanly to idle if opening the CDP session fails during POST /api/record", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t06-err-"));
    const app = createUiApp({
      dataDir: tempDir,
      isPackaged: false,
      openBrowserSession: async () => {
        throw new Error("CDP endpoint unreachable");
      },
    });

    const sse = await openSseStream(app);
    try {
      const mark = sse.mark();
      const res = await dispatchRequest(app, "POST", "/api/record", {
        workflow: "berkas",
        character: "lass",
      });
      assert.equal(res.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        mark,
      );
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Ticket 06: Web mode (pnpm ui) & CLI (pnpm record) external fallback", () => {
  it("uses external browser fallback, navigates to GAME_LOBBY_URL, and closes external browser on stop when GCW_CDP_ENDPOINT is unset", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t06-web-"));
    const surface = createFakeRecordingSurface({ pageUrl: "about:blank" });
    const gotoCalls: string[] = [];
    let externalLaunchCalls = 0;

    const pageObj = surface.page as unknown as Record<string, unknown>;
    pageObj.goto = async (url: string) => {
      gotoCalls.push(url);
      return null;
    };

    const fakeExternalSession: PersistentGameSession = {
      context: surface.context,
      page: surface.page,
      isEmbedded: false,
      close: async () => {
        await surface.context.close();
      },
    };

    const app = createUiApp({
      dataDir: tempDir,
      isPackaged: false,
      openBrowserSession: () =>
        openGameBrowserSession({
          env: {},
          launchExternal: async () => {
            externalLaunchCalls += 1;
            return fakeExternalSession;
          },
        }),
    });

    const sse = await openSseStream(app);

    try {
      let mark = sse.mark();
      const recRes = await dispatchRequest(app, "POST", "/api/record", {
        workflow: "berkas",
        character: "lass",
      });
      assert.equal(recRes.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "recording",
        mark,
      );
      await new Promise((r) => setTimeout(r, 25));

      mark = sse.mark();
      const stopRes = await dispatchRequest(app, "POST", "/api/stop");
      assert.equal(stopRes.status, 200);
      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        mark,
      );

      assert.equal(externalLaunchCalls, 1);
      assert.deepEqual(gotoCalls, [GAME_LOBBY_URL]);
      assert.equal(
        surface.counts.contextClose,
        1,
        "external browser context should close when recording stops",
      );

      const recordingsRoot = path.join(tempDir, "recordings");
      const dirs = await fs.readdir(recordingsRoot);
      assert.equal(dirs.length, 1);
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps CLI pnpm record (src/cli/record.ts) on external launchPersistentGameBrowser fallback", async () => {
    const cliSource = await fs.readFile(
      path.resolve(process.cwd(), "src/cli/record.ts"),
      "utf-8",
    );
    assert.match(cliSource, /launchPersistentGameBrowser\(/);
    assert.doesNotMatch(cliSource, /connectEmbeddedGameBrowser/);
  });
});

describe("Ticket 06: Packaged mode blocks RunRecording and telemetry recording", () => {
  it("blocks POST /api/record with 404 and ignores recordTelemetry in POST /api/start when packaged", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t06-pkg-"));
    const harness = createFakeEmbeddedCdpRecorderHarness();

    let runCount = 0;
    const workflow: Workflow = {
      name: WorkflowName.Berkas,
      displayName: "Berkas Fake",
      async prepareRoom(): Promise<void> {},
      async executeRun(): Promise<SingleRunResult> {
        runCount += 1;
        return {
          outcome: RunOutcome.Victory,
          durationMs: 10,
          reason: "ok",
        };
      },
    };

    const app = createUiApp({
      dataDir: tempDir,
      isPackaged: true,
      openBrowserSession: () =>
        connectEmbeddedGameBrowser("http://127.0.0.1:9229", {
          connector: harness.connector,
        }),
      workflowOverride: workflow,
    });

    const sse = await openSseStream(app);

    try {
      const recRes = await dispatchRequest(app, "POST", "/api/record", {
        workflow: "berkas",
        character: "lass",
      });
      assert.equal(recRes.status, 404);
      assert.equal(
        harness.counts.connectCalls.length,
        0,
        "packaged mode must not connect CDP for /api/record",
      );

      const mark = sse.mark();
      const startRes = await dispatchRequest(app, "POST", "/api/start", {
        workflow: WorkflowName.Berkas,
        characterId: "lass",
        maxRuns: 1,
        infinite: false,
        retries: 0,
        stopOnFailure: false,
        recordTelemetry: true,
        difficulty: DifficultyPreset.Heroic,
      });
      assert.equal(startRes.status, 200);

      await sse.waitForEvent(
        (ev) => ev.kind === "status" && ev.mode === "idle",
        mark,
      );

      assert.equal(runCount, 1);
      assert.equal(
        harness.surface.counts.exposeBindingCalls,
        0,
        "packaged mode must not start SessionRecorder even if recordTelemetry is true",
      );
      const recordingsExist = await fs
        .access(path.join(tempDir, "recordings"))
        .then(() => true)
        .catch(() => false);
      assert.equal(
        recordingsExist,
        false,
        "packaged mode must not create recordings directory",
      );
    } finally {
      sse.disconnect();
      await app.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Ticket 06: Dashboard UI visibility for RunRecording & telemetry in Electron desktop", () => {
  let tempDataDir = "";
  let browser: Browser;

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t06-ui-"));
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  async function mountElectronDashboard(
    page: Page,
    app: UiApp,
  ): Promise<void> {
    await page.addInitScript(`
      window.gcwDesktop = {
        isElectron: true,
        setStageBounds: function() {},
        setGameVisible: function() {},
        reloadGame: function() {},
        openGameDevTools: function() {},
      };
    `);

    await page.route("http://gcw.local/**", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/api/events") {
        await route.fulfill({
          status: 200,
          contentType: "text/event-stream",
          body: 'data: {"kind":"status","mode":"idle"}\n\n',
        });
        return;
      }
      const captured = await dispatchRequest(
        app,
        req.method(),
        url.pathname + url.search,
        req.postData() ? JSON.parse(req.postData()!) : undefined,
      );
      const contentType =
        url.pathname === "/"
          ? "text/html; charset=utf-8"
          : url.pathname.endsWith(".png")
            ? "image/png"
            : "application/json; charset=utf-8";
      await route.fulfill({
        status: captured.status,
        contentType,
        body: captured.body,
      });
    });
  }

  it("hides #recordActionsRow (#recordBtn) and #recordTelemetryRow in packaged Electron builds and shows them in Electron devMode", async () => {
    // 1. Packaged Electron -> hidden
    const pkgApp = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const pkgPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await mountElectronDashboard(pkgPage, pkgApp);
      await pkgPage.goto("http://gcw.local/", { waitUntil: "networkidle" });

      assert.equal(await pkgPage.locator("#recordActionsRow").isVisible(), false);
      assert.equal(await pkgPage.locator("#recordBtn").isVisible(), false);
      assert.equal(await pkgPage.locator("#recordTelemetryRow").isVisible(), false);
    } finally {
      await pkgPage.close();
      await pkgApp.close();
    }

    // 2. DevMode Electron -> visible
    const devApp = createUiApp({ dataDir: tempDataDir, isPackaged: false });
    const devPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await mountElectronDashboard(devPage, devApp);
      await devPage.goto("http://gcw.local/", { waitUntil: "networkidle" });

      assert.equal(await devPage.locator("#recordActionsRow").isVisible(), true);
      assert.equal(await devPage.locator("#recordBtn").isVisible(), true);
      assert.equal(await devPage.locator("#recordTelemetryRow").isVisible(), true);
    } finally {
      await devPage.close();
      await devApp.close();
    }
  });
});
