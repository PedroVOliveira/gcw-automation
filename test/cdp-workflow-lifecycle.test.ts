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
  resolveBrowserMode,
  selectEmbeddedGamePage,
  type CdpConnector,
  type PersistentGameSession,
} from "../src/core/browser.js";
import {
  DifficultyPreset,
  RunOutcome,
  WorkflowName,
} from "../src/core/constants.js";
import type { SingleRunResult, Workflow } from "../src/core/domain.js";
import { updateUserSettings } from "../src/core/user-settings.js";
import {
  parseDevToolsActivePort,
  resolveCdpEndpoint,
  resolveCdpPortSwitch,
} from "../src/desktop/cdp-config.js";
import { createUiApp, type UiApp } from "../src/ui/server.js";

function fakePage(url: string): Page {
  return {
    url: () => url,
  } as unknown as Page;
}

describe("Ticket 02: CDP browser mode selection", () => {
  it("selects cdp mode with trimmed endpoint when GCW_CDP_ENDPOINT is set", () => {
    const resolved = resolveBrowserMode({
      GCW_CDP_ENDPOINT: "  http://127.0.0.1:9229  ",
    });
    assert.deepEqual(resolved, {
      mode: "cdp",
      cdpEndpoint: "http://127.0.0.1:9229",
    });
  });

  it("falls back to external mode when GCW_CDP_ENDPOINT is unset or blank", () => {
    assert.deepEqual(resolveBrowserMode({}), { mode: "external" });
    assert.deepEqual(resolveBrowserMode({ GCW_CDP_ENDPOINT: "   " }), {
      mode: "external",
    });
  });
});

describe("Ticket 02: Embedded game page selection over CDP", () => {
  it("picks the game origin page over dashboard, localhost, devtools, and about:blank", () => {
    const dashboard = fakePage("http://127.0.0.1:54321/");
    const devtools = fakePage("devtools://devtools/bundled/inspector.html");
    const blank = fakePage("about:blank");
    const game = fakePage("https://game.grandchaseweb.com.br/lobby.html");

    const selected = selectEmbeddedGamePage([dashboard, devtools, blank, game]);
    assert.equal(selected, game);
  });

  it("selects an active match page on the game origin", () => {
    const dashboard = fakePage("http://127.0.0.1:4173/");
    const match = fakePage("https://game.grandchaseweb.com.br/game.html?room=1");

    const selected = selectEmbeddedGamePage([dashboard, match]);
    assert.equal(selected, match);
  });

  it("falls back to a non-local, non-devtools http(s) page if game redirects to login domain", () => {
    const dashboard = fakePage("http://localhost:4173/");
    const devtools = fakePage("chrome-devtools://devtools/bundled/inspector.html");
    const oauthLogin = fakePage("https://auth.grandchaseweb.com.br/login");

    const selected = selectEmbeddedGamePage([dashboard, devtools, oauthLogin]);
    assert.equal(selected, oauthLogin);
  });

  it("throws when only dashboard or devtools pages are present", () => {
    const dashboard = fakePage("http://127.0.0.1:4173/");
    const devtools = fakePage("devtools://devtools/bundled/inspector.html");

    assert.throws(
      () => selectEmbeddedGamePage([dashboard, devtools]),
      /WebContentsView/,
    );
  });
});

interface FakeCdpHarness {
  readonly connector: CdpConnector;
  readonly gamePage: Page;
  readonly gameContext: BrowserContext;
  readonly counts: {
    connectCalls: string[];
    browserClose: number;
    contextClose: number;
    pageClose: number;
    pageReload: number;
  };
}

function createFakeCdpHarness(
  pageUrls: readonly string[] = [
    "http://127.0.0.1:4173/",
    "https://game.grandchaseweb.com.br/lobby.html",
  ],
): FakeCdpHarness {
  const counts = {
    connectCalls: [] as string[],
    browserClose: 0,
    contextClose: 0,
    pageClose: 0,
    pageReload: 0,
  };

  let gameContext!: BrowserContext;
  const pages = pageUrls.map((url) => {
    const page = {
      url: () => url,
      context: () => gameContext,
      close: async () => {
        counts.pageClose += 1;
      },
      reload: async () => {
        counts.pageReload += 1;
      },
    } as unknown as Page;
    return page;
  });

  gameContext = {
    pages: () => pages,
    close: async () => {
      counts.contextClose += 1;
    },
  } as unknown as BrowserContext;

  const browser = {
    contexts: () => [gameContext],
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

  const gamePage =
    pages.find((p) => p.url().startsWith("https://game.grandchaseweb.com.br")) ??
    pages[0]!;

  return { connector, gamePage, gameContext, counts };
}

describe("Ticket 02: CDP connection and non-destructive close", () => {
  it("connects via connectOverCDP, marks isEmbedded, and close() only disconnects browser without closing context or page", async () => {
    const harness = createFakeCdpHarness();

    const session = await connectEmbeddedGameBrowser("http://127.0.0.1:9229", {
      connector: harness.connector,
    });

    assert.deepEqual(harness.counts.connectCalls, ["http://127.0.0.1:9229"]);
    assert.equal(session.isEmbedded, true);
    assert.equal(session.page, harness.gamePage);
    assert.equal(session.context, harness.gameContext);

    await session.close();
    await session.close();

    assert.equal(harness.counts.browserClose, 1);
    assert.equal(harness.counts.contextClose, 0);
    assert.equal(harness.counts.pageClose, 0);
    assert.equal(harness.counts.pageReload, 0);
  });

  it("disconnects CDP browser cleanly if no game WebContentsView page is found", async () => {
    const harness = createFakeCdpHarness(["http://127.0.0.1:4173/"]);

    await assert.rejects(
      () =>
        connectEmbeddedGameBrowser("http://127.0.0.1:9229", {
          connector: harness.connector,
        }),
      /WebContentsView/,
    );

    assert.equal(harness.counts.browserClose, 1);
    assert.equal(harness.counts.contextClose, 0);
    assert.equal(harness.counts.pageClose, 0);
  });

  it("openGameBrowserSession routes to CDP when GCW_CDP_ENDPOINT is set and external fallback when unset", async () => {
    const harness = createFakeCdpHarness();
    let externalLaunchCalls = 0;
    const fakeExternalSession: PersistentGameSession = {
      context: {} as BrowserContext,
      page: fakePage("https://game.grandchaseweb.com.br/lobby.html"),
      close: async () => {},
      isEmbedded: false,
    };

    const cdpSession = await openGameBrowserSession({
      env: { GCW_CDP_ENDPOINT: "http://127.0.0.1:9229" },
      connector: harness.connector,
      launchExternal: async () => {
        externalLaunchCalls += 1;
        return fakeExternalSession;
      },
    });
    assert.equal(cdpSession.isEmbedded, true);
    assert.equal(harness.counts.connectCalls.length, 1);
    assert.equal(externalLaunchCalls, 0);

    const externalSession = await openGameBrowserSession({
      env: {},
      connector: harness.connector,
      launchExternal: async () => {
        externalLaunchCalls += 1;
        return fakeExternalSession;
      },
    });
    assert.equal(externalSession, fakeExternalSession);
    assert.equal(externalSession.isEmbedded, false);
    assert.equal(externalLaunchCalls, 1);
    assert.equal(harness.counts.connectCalls.length, 1);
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

function createFakeEmbeddedPageForServer(harness: FakeCdpHarness): Page {
  const basePage = harness.gamePage as unknown as Record<string, unknown>;
  basePage.on = () => basePage;
  basePage.off = () => basePage;
  basePage.once = () => basePage;
  basePage.isClosed = () => false;
  basePage.evaluate = async () => null;
  basePage.goto = async () => null;
  basePage.screenshot = async () => Buffer.from("");
  return harness.gamePage;
}

describe("Ticket 02: Always-open embedded WebContentsView lifecycle in UI server", () => {
  it("preserves the embedded game view (disconnects CDP only) on finite maxRuns completion, graceful stop, and force stop", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t02-"));

    try {
      // 1. Finite maxRuns completion
      {
        const harness = createFakeCdpHarness();
        createFakeEmbeddedPageForServer(harness);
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
        const afterConnect = sse.mark();
        const startRes = await dispatchRequest(app, "POST", "/api/start", {
          workflow: WorkflowName.Berkas,
          characterId: "lass",
          maxRuns: 1,
          infinite: false,
          retries: 0,
          stopOnFailure: false,
          difficulty: DifficultyPreset.Heroic,
        });
        assert.equal(startRes.status, 200);

        await sse.waitForEvent(
          (ev) => ev.kind === "progress" && ev.type === "run-victory",
          afterConnect,
        );
        await sse.waitForEvent(
          (ev) => ev.kind === "status" && ev.mode === "idle",
          afterConnect,
        );

        assert.equal(runCount, 1);
        assert.equal(harness.counts.browserClose, 1);
        assert.equal(harness.counts.contextClose, 0);
        assert.equal(harness.counts.pageClose, 0);
        assert.equal(harness.counts.pageReload, 0);

        sse.disconnect();
        await app.close();
      }

      // 2. Graceful stop and Force stop
      for (const stopMode of ["graceful", "force"] as const) {
        const harness = createFakeCdpHarness();
        createFakeEmbeddedPageForServer(harness);
        let releaseRun!: () => void;
        const runStarted = new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        let allowFinish!: () => void;
        const finishGate = new Promise<void>((resolve) => {
          allowFinish = resolve;
        });

        const workflow: Workflow = {
          name: WorkflowName.Berkas,
          displayName: "Berkas Fake",
          async prepareRoom(): Promise<void> {},
          async executeRun(ctx): Promise<SingleRunResult> {
            releaseRun();
            if (stopMode === "force") {
              while (!ctx.isAborted()) {
                await new Promise((r) => setTimeout(r, 10));
              }
              return {
                outcome: RunOutcome.Aborted,
                durationMs: 10,
                reason: "aborted",
              };
            }
            await finishGate;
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
        const afterConnect = sse.mark();
        await dispatchRequest(app, "POST", "/api/start", {
          workflow: WorkflowName.Berkas,
          characterId: "lass",
          maxRuns: 5,
          infinite: false,
          retries: 0,
          stopOnFailure: false,
          difficulty: DifficultyPreset.Heroic,
        });

        await runStarted;

        if (stopMode === "graceful") {
          await dispatchRequest(app, "POST", "/api/stop");
          allowFinish();
        } else {
          await dispatchRequest(app, "POST", "/api/force-stop");
        }

        await sse.waitForEvent(
          (ev) => ev.kind === "status" && ev.mode === "idle",
          afterConnect,
        );

        assert.equal(
          harness.counts.browserClose,
          1,
          `expected CDP disconnect on ${stopMode} stop`,
        );
        assert.equal(
          harness.counts.contextClose,
          0,
          `must not close context on ${stopMode} stop`,
        );
        assert.equal(
          harness.counts.pageClose,
          0,
          `must not close page on ${stopMode} stop`,
        );
        assert.equal(
          harness.counts.pageReload,
          0,
          `must not reload page on ${stopMode} stop`,
        );

        sse.disconnect();
        await app.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Ticket 02: Electron main local CDP configuration", () => {
  it("enables local remote-debugging-port before app.whenReady() and sets GCW_CDP_ENDPOINT", async () => {
    const mainSource = await fs.readFile(
      path.resolve(process.cwd(), "src/desktop/main.ts"),
      "utf-8",
    );

    const cdpSwitchIdx = mainSource.indexOf("remote-debugging-port");
    const whenReadyIdx = mainSource.indexOf("app.whenReady()");
    assert.ok(cdpSwitchIdx !== -1, "expected remote-debugging-port switch");
    assert.ok(whenReadyIdx !== -1, "expected app.whenReady()");
    assert.ok(
      cdpSwitchIdx < whenReadyIdx,
      "remote-debugging-port must be configured before app.whenReady()",
    );
    assert.match(mainSource, /appendSwitch\(\s*["']remote-debugging-port["']/);
    assert.match(
      mainSource,
      /appendSwitch\(\s*["']remote-debugging-address["']\s*,\s*["']127\.0\.0\.1["']\s*\)/,
    );
    assert.match(mainSource, /process\.env\.GCW_CDP_ENDPOINT\s*=/);
    assert.doesNotMatch(
      mainSource,
      /\b9229\b/,
      "must not hardcode Node.js inspector port 9229 for Electron CDP",
    );
  });

  it("uses ephemeral port 0 by default and respects valid explicit GCW_CDP_PORT", () => {
    assert.equal(resolveCdpPortSwitch(undefined), 0);
    assert.equal(resolveCdpPortSwitch(""), 0);
    assert.equal(resolveCdpPortSwitch("not-a-port"), 0);
    assert.equal(resolveCdpPortSwitch("0"), 0);
    assert.equal(resolveCdpPortSwitch("70000"), 0);
    assert.equal(resolveCdpPortSwitch("9333"), 9333);
    assert.equal(resolveCdpPortSwitch(" 9444 "), 9444);
  });

  it("parses Chromium DevToolsActivePort contents safely", () => {
    assert.equal(
      parseDevToolsActivePort("54321\n/devtools/browser/abc-123\n"),
      54321,
    );
    assert.equal(parseDevToolsActivePort("  41234\r\n/devtools/browser/x"), 41234);
    assert.equal(parseDevToolsActivePort(""), null);
    assert.equal(parseDevToolsActivePort("0\n/devtools/browser/x"), null);
    assert.equal(parseDevToolsActivePort("70000\n/devtools/browser/x"), null);
    assert.equal(parseDevToolsActivePort("invalid\n/devtools/browser/x"), null);
  });

  it("resolves CDP endpoint from explicit port or DevToolsActivePort in userDataDir", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-cdp-port-"));
    try {
      const explicit = await resolveCdpEndpoint({
        explicitPort: 9333,
        userDataDir: tempDir,
      });
      assert.equal(explicit, "http://127.0.0.1:9333");

      // Simulate Chromium writing DevToolsActivePort slightly after startup
      setTimeout(() => {
        void fs.writeFile(
          path.join(tempDir, "DevToolsActivePort"),
          "58123\n/devtools/browser/test-id\n",
          "utf-8",
        );
      }, 30);

      const ephemeral = await resolveCdpEndpoint({
        explicitPort: 0,
        userDataDir: tempDir,
        timeoutMs: 1_000,
        pollIntervalMs: 15,
      });
      assert.equal(ephemeral, "http://127.0.0.1:58123");

      // Missing DevToolsActivePort rejects with a clear timeout error
      const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-cdp-empty-"));
      try {
        await assert.rejects(
          () =>
            resolveCdpEndpoint({
              explicitPort: 0,
              userDataDir: emptyDir,
              timeoutMs: 60,
              pollIntervalMs: 15,
            }),
          /DevToolsActivePort/,
        );
      } finally {
        await fs.rm(emptyDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Ticket 02: Subtle 'Automação ativa' indicator in stage", () => {
  let tempDataDir: string;
  let browser: Browser;

  before(async () => {
    tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-t02-ui-"));
    await updateUserSettings({ tutorialSeen: true }, tempDataDir);
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await fs.rm(tempDataDir, { recursive: true, force: true });
  });

  it("shows 'Automação ativa' while running/pausing/stopping without blocking pointer interaction, and hides when paused or idle", async () => {
    const app = createUiApp({ dataDir: tempDataDir, isPackaged: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

    try {
      await page.addInitScript(`
        window.gcwDesktop = {
          isElectron: true,
          setStageBounds: function() {},
          setGameVisible: function() {},
          reloadGame: function() {},
          openGameDevTools: function() {},
        };
        window.EventSource = function FakeEventSource() {
          var self = this;
          this.onmessage = null;
          this.close = function() {};
          window.__emitSse = function(payload) {
            if (self.onmessage) {
              self.onmessage({ data: JSON.stringify(payload) });
            }
          };
        };
      `);

      await page.route("http://gcw.local/**", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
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

      await page.goto("http://gcw.local/", { waitUntil: "networkidle" });

      const badge = page.locator("#stageAutomationBadge");
      const stageSlot = page.locator("#gameStageSlot");

      // Initially idle -> hidden
      assert.equal(await badge.isVisible(), false);

      // Running -> visible with "Automação ativa" and pointer-events: none
      await page.evaluate(() => {
        (window as unknown as { __emitSse: (p: unknown) => void }).__emitSse({
          kind: "status",
          mode: "running",
        });
      });

      assert.equal(await badge.isVisible(), true);
      assert.match((await badge.textContent()) ?? "", /Automação ativa/);
      const pointerEvents = await badge.evaluate(
        (el) => window.getComputedStyle(el).pointerEvents,
      );
      assert.equal(pointerEvents, "none");
      assert.equal(
        await stageSlot.evaluate((el) =>
          el.classList.contains("automation-active"),
        ),
        true,
      );

      // Ensure stage slot remains clickable (not blocked by badge or overlay)
      const stageClicks = await stageSlot.evaluate((el) => {
        let count = 0;
        el.addEventListener("click", () => {
          count += 1;
        });
        (window as unknown as Record<string, unknown>).__getStageClicks = () =>
          count;
        return count;
      });
      assert.equal(stageClicks, 0);
      await stageSlot.click();
      const afterClick = await page.evaluate(() =>
        (window as unknown as { __getStageClicks: () => number }).__getStageClicks(),
      );
      assert.equal(afterClick, 1);

      // Pausing and stopping keep the indicator visible
      for (const activeMode of ["pausing", "stopping"] as const) {
        await page.evaluate((m) => {
          (window as unknown as { __emitSse: (p: unknown) => void }).__emitSse({
            kind: "status",
            mode: m,
          });
        }, activeMode);
        assert.equal(
          await badge.isVisible(),
          true,
          `expected badge visible in ${activeMode}`,
        );
      }

      // Paused and idle hide the indicator
      for (const inactiveMode of ["paused", "idle"] as const) {
        await page.evaluate((m) => {
          (window as unknown as { __emitSse: (p: unknown) => void }).__emitSse({
            kind: "status",
            mode: m,
          });
        }, inactiveMode);
        assert.equal(
          await badge.isVisible(),
          false,
          `expected badge hidden in ${inactiveMode}`,
        );
      }
    } finally {
      await page.close();
      await app.close();
    }
  });
});
