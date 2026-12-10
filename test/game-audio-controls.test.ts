import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, afterEach, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import type { UserSettings } from "../src/core/domain.js";
import {
  buildGameAudioInitScript,
  buildSetGameAudioScript,
} from "../src/core/game-audio.js";
import {
  GameViewController,
  type GameViewAdapter,
} from "../src/desktop/game-view-controller.js";
import {
  DEFAULT_USER_SETTINGS,
  loadUserSettings,
  updateUserSettings,
  UserSettingsValidationError,
  validateUserSettingsPatch,
} from "../src/core/user-settings.js";
import { createUiApp, type UiApp } from "../src/ui/server.js";

interface CapturedResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

async function dispatchRequest(
  app: UiApp,
  method: string,
  urlPath: string,
  body?: string,
): Promise<CapturedResponse> {
  const req = Readable.from(
    body !== undefined ? [Buffer.from(body, "utf-8")] : [],
  ) as unknown as IncomingMessage;
  req.method = method;
  req.url = urlPath;
  req.headers = body !== undefined ? { "content-type": "application/json" } : {};

  let status = 200;
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];

  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v;
        }
      }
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
  return { status, headers, body: Buffer.concat(chunks) };
}

const tempDirs: string[] = [];
const activeApps: UiApp[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-audio-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeApps.length > 0) {
    const app = activeApps.pop();
    if (app) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Ticket 05: UserSettings audioVolume & audioMuted persistence and validation", () => {
  it("defaults audioVolume to 100 and audioMuted to false", async () => {
    const dataDir = await makeTempDir();
    assert.equal(DEFAULT_USER_SETTINGS.audioVolume, 100);
    assert.equal(DEFAULT_USER_SETTINGS.audioMuted, false);

    const loaded = await loadUserSettings(dataDir);
    assert.equal(loaded.audioVolume, 100);
    assert.equal(loaded.audioMuted, false);
  });

  it("clamps and rounds finite audioVolume to 0..100 and validates audioMuted boolean", async () => {
    const clampedLow = validateUserSettingsPatch(
      { audioVolume: -25 },
      DEFAULT_USER_SETTINGS,
    );
    assert.equal(clampedLow.audioVolume, 0);

    const clampedHigh = validateUserSettingsPatch(
      { audioVolume: 142.8 },
      DEFAULT_USER_SETTINGS,
    );
    assert.equal(clampedHigh.audioVolume, 100);

    const roundedMid = validateUserSettingsPatch(
      { audioVolume: 37.6, audioMuted: true },
      DEFAULT_USER_SETTINGS,
    );
    assert.equal(roundedMid.audioVolume, 38);
    assert.equal(roundedMid.audioMuted, true);

    assert.throws(
      () => validateUserSettingsPatch({ audioVolume: Number.NaN }, DEFAULT_USER_SETTINGS),
      UserSettingsValidationError,
    );
    assert.throws(
      () => validateUserSettingsPatch({ audioVolume: "50" }, DEFAULT_USER_SETTINGS),
      UserSettingsValidationError,
    );
    assert.throws(
      () =>
        validateUserSettingsPatch(
          { audioVolume: Number.POSITIVE_INFINITY },
          DEFAULT_USER_SETTINGS,
        ),
      UserSettingsValidationError,
    );
    assert.throws(
      () => validateUserSettingsPatch({ audioMuted: "true" }, DEFAULT_USER_SETTINGS),
      UserSettingsValidationError,
    );
  });

  it("sanitizes corrupted or out-of-range stored audio values on disk", async () => {
    const dataDir = await makeTempDir();
    await fs.writeFile(
      path.join(dataDir, "user-settings.json"),
      JSON.stringify({
        audioVolume: 250,
        audioMuted: "invalid",
      }),
      "utf-8",
    );
    const loadedHigh = await loadUserSettings(dataDir);
    assert.equal(loadedHigh.audioVolume, 100);
    assert.equal(loadedHigh.audioMuted, false);

    await fs.writeFile(
      path.join(dataDir, "user-settings.json"),
      JSON.stringify({
        audioVolume: "loud",
        audioMuted: true,
      }),
      "utf-8",
    );
    const loadedInvalid = await loadUserSettings(dataDir);
    assert.equal(loadedInvalid.audioVolume, 100);
    assert.equal(loadedInvalid.audioMuted, true);
  });

  it("persists audioVolume and audioMuted via /api/settings across app restarts and rejects invalid values with 400", async () => {
    const dataDir = await makeTempDir();
    const app1 = createUiApp({ dataDir });
    activeApps.push(app1);

    const putRes = await dispatchRequest(
      app1,
      "PUT",
      "/api/settings",
      JSON.stringify({ audioVolume: 42, audioMuted: true }),
    );
    assert.equal(putRes.status, 200);
    const putBody = JSON.parse(putRes.body.toString("utf-8")) as {
      settings: UserSettings;
    };
    assert.equal(putBody.settings.audioVolume, 42);
    assert.equal(putBody.settings.audioMuted, true);

    const badRes = await dispatchRequest(
      app1,
      "PUT",
      "/api/settings",
      JSON.stringify({ audioVolume: "bad" }),
    );
    assert.equal(badRes.status, 400);

    await app1.close();
    activeApps.pop();

    const app2 = createUiApp({ dataDir });
    activeApps.push(app2);
    const getRes = await dispatchRequest(app2, "GET", "/api/settings");
    assert.equal(getRes.status, 200);
    const getBody = JSON.parse(getRes.body.toString("utf-8")) as {
      settings: UserSettings;
    };
    assert.equal(getBody.settings.audioVolume, 42);
    assert.equal(getBody.settings.audioMuted, true);

    // Unrelated updates preserve audio settings
    const preserved = await updateUserSettings({ maxRuns: 7 }, dataDir);
    assert.equal(preserved.audioVolume, 42);
    assert.equal(preserved.audioMuted, true);
  });
});

describe("Ticket 05: Game audio hook (Web Audio API & HTMLMediaElement)", () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
  });

  it("scales Web Audio API output via a master GainNode and updates live without double-wrapping", async () => {
    const context = await browser.newContext();
    try {
      // Spy installed BEFORE game-audio init script to observe real connections to ctx.destination
      await context.addInitScript(() => {
        const w = window as unknown as {
          __connectedToDestination: Array<{ node: AudioNode; dest: AudioNode }>;
        };
        w.__connectedToDestination = [];
        const nativeConnect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (
          this: AudioNode,
          dest: AudioNode | AudioParam,
          ...rest: unknown[]
        ) {
          if (
            dest &&
            typeof dest === "object" &&
            "context" in dest &&
            dest === (dest as AudioNode).context?.destination
          ) {
            w.__connectedToDestination.push({ node: this, dest: dest as AudioNode });
          }
          return (nativeConnect as (...args: unknown[]) => unknown).call(
            this,
            dest,
            ...rest,
          ) as AudioNode;
        };
      });

      await context.addInitScript(buildGameAudioInitScript(40, false));
      const page = await context.newPage();
      await page.setContent("<!doctype html><html><body></body></html>");

      const initialState = await page.evaluate(() => {
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const returned = osc.connect(ctx.destination);
        const w = window as unknown as {
          __connectedToDestination: Array<{ node: AudioNode; dest: AudioNode }>;
        };
        const masterNodes = w.__connectedToDestination.filter(
          (entry) => entry.node instanceof GainNode,
        );
        return {
          returnedIsDestination: returned === ctx.destination,
          directOscConnections: w.__connectedToDestination.filter(
            (entry) => entry.node === osc,
          ).length,
          masterGainCount: masterNodes.length,
          masterGainValue:
            masterNodes[0] && masterNodes[0].node instanceof GainNode
              ? masterNodes[0].node.gain.value
              : null,
        };
      });

      assert.equal(initialState.returnedIsDestination, true);
      assert.equal(initialState.directOscConnections, 0);
      assert.equal(initialState.masterGainCount, 1);
      assert.ok(
        initialState.masterGainValue !== null &&
          Math.abs(initialState.masterGainValue - 0.4) < 1e-4,
        `Expected initial master gain ~0.4, got ${initialState.masterGainValue}`,
      );

      // Mute -> gain becomes 0; unmute at 65% -> gain becomes 0.65 (and remains idempotent)
      await page.evaluate(buildSetGameAudioScript(40, true));
      const mutedGain = await page.evaluate(() => {
        const w = window as unknown as {
          __connectedToDestination: Array<{ node: AudioNode; dest: AudioNode }>;
        };
        const gainNode = w.__connectedToDestination[0]?.node;
        return gainNode instanceof GainNode ? gainNode.gain.value : null;
      });
      assert.equal(mutedGain, 0);

      await page.evaluate(buildSetGameAudioScript(65, false));
      await page.evaluate(buildSetGameAudioScript(65, false));
      const restoredGain = await page.evaluate(() => {
        const w = window as unknown as {
          __connectedToDestination: Array<{ node: AudioNode; dest: AudioNode }>;
        };
        const gainNode = w.__connectedToDestination[0]?.node;
        return gainNode instanceof GainNode ? gainNode.gain.value : null;
      });
      assert.ok(
        restoredGain !== null && Math.abs(restoredGain - 0.65) < 1e-4,
        `Expected restored master gain ~0.65, got ${restoredGain}`,
      );
    } finally {
      await context.close();
    }
  });

  it("scales HTMLMediaElement (<audio>, <video>, new Audio()) volume & mute while preserving logical element state", async () => {
    const context = await browser.newContext();
    try {
      await context.addInitScript(() => {
        const w = window as unknown as {
          __nativeVolumeDesc?: PropertyDescriptor;
          __nativeMutedDesc?: PropertyDescriptor;
        };
        w.__nativeVolumeDesc = Object.getOwnPropertyDescriptor(
          HTMLMediaElement.prototype,
          "volume",
        );
        w.__nativeMutedDesc = Object.getOwnPropertyDescriptor(
          HTMLMediaElement.prototype,
          "muted",
        );
      });

      await context.addInitScript(buildGameAudioInitScript(50, false));
      const page = await context.newPage();
      await page.setContent(`
        <!doctype html>
        <html>
          <body>
            <audio id="bgm"></audio>
            <video id="sfx" muted></video>
          </body>
        </html>
      `);

      const initialMedia = await page.evaluate(() => {
        const w = window as unknown as {
          __nativeVolumeDesc: PropertyDescriptor;
          __nativeMutedDesc: PropertyDescriptor;
        };
        const bgm = document.getElementById("bgm") as HTMLAudioElement;
        const sfx = document.getElementById("sfx") as HTMLVideoElement;
        const detached = new Audio();

        bgm.volume = 0.8;
        void detached.play().catch(() => {});

        return {
          bgmLogicalVolume: bgm.volume,
          bgmNativeVolume: w.__nativeVolumeDesc.get!.call(bgm) as number,
          bgmNativeMuted: w.__nativeMutedDesc.get!.call(bgm) as boolean,
          sfxNativeMuted: w.__nativeMutedDesc.get!.call(sfx) as boolean,
          detachedNativeVolume: w.__nativeVolumeDesc.get!.call(detached) as number,
        };
      });

      assert.ok(Math.abs(initialMedia.bgmLogicalVolume - 0.8) < 1e-4);
      assert.ok(Math.abs(initialMedia.bgmNativeVolume - 0.4) < 1e-4);
      assert.equal(initialMedia.bgmNativeMuted, false);
      assert.equal(initialMedia.sfxNativeMuted, true);
      assert.ok(Math.abs(initialMedia.detachedNativeVolume - 0.5) < 1e-4);

      // Mute globally -> bgm native muted becomes true
      await page.evaluate(buildSetGameAudioScript(50, true));
      const whileMuted = await page.evaluate(() => {
        const w = window as unknown as {
          __nativeMutedDesc: PropertyDescriptor;
        };
        const bgm = document.getElementById("bgm") as HTMLAudioElement;
        return {
          bgmLogicalMuted: bgm.muted,
          bgmNativeMuted: w.__nativeMutedDesc.get!.call(bgm) as boolean,
        };
      });
      assert.equal(whileMuted.bgmLogicalMuted, false);
      assert.equal(whileMuted.bgmNativeMuted, true);

      // Unmute and raise volume to 75% -> bgm unmuted (0.8 * 0.75 = 0.6), sfx stays muted because page muted it
      await page.evaluate(buildSetGameAudioScript(75, false));
      const afterUnmute = await page.evaluate(() => {
        const w = window as unknown as {
          __nativeVolumeDesc: PropertyDescriptor;
          __nativeMutedDesc: PropertyDescriptor;
        };
        const bgm = document.getElementById("bgm") as HTMLAudioElement;
        const sfx = document.getElementById("sfx") as HTMLVideoElement;
        return {
          bgmNativeMuted: w.__nativeMutedDesc.get!.call(bgm) as boolean,
          bgmNativeVolume: w.__nativeVolumeDesc.get!.call(bgm) as number,
          sfxNativeMuted: w.__nativeMutedDesc.get!.call(sfx) as boolean,
        };
      });
      assert.equal(afterUnmute.bgmNativeMuted, false);
      assert.ok(Math.abs(afterUnmute.bgmNativeVolume - 0.6) < 1e-4);
      assert.equal(afterUnmute.sfxNativeMuted, true);
    } finally {
      await context.close();
    }
  });
});

describe("Ticket 05: Electron GameViewController, preload, game-preload & main IPC audio wiring", () => {
  it("tracks audioVolume & audioMuted in GameViewController, clamps volume, and reapplies on navigation", () => {
    const muteCalls: boolean[] = [];
    const volumeCalls: Array<{ volume: number; muted: boolean }> = [];
    const adapter: GameViewAdapter = {
      setBounds() {},
      setZoomFactor() {},
      setVisible() {},
      reload() {},
      openDevTools() {},
      setAudioMuted(muted) {
        muteCalls.push(muted);
      },
      setAudioVolume(volume, muted) {
        volumeCalls.push({ volume, muted });
      },
    };

    const controller = new GameViewController(adapter, { isDevMode: false });
    assert.deepEqual(controller.getAudioState(), { volume: 100, muted: false });

    const mutedState = controller.setAudio({ volume: 35.6, muted: true });
    assert.deepEqual(mutedState, { volume: 36, muted: true });
    assert.deepEqual(muteCalls, [true]);
    assert.deepEqual(volumeCalls, [{ volume: 36, muted: true }]);

    // Unmuting preserves configured slider volume
    const unmutedState = controller.setAudio({ muted: false });
    assert.deepEqual(unmutedState, { volume: 36, muted: false });
    assert.deepEqual(muteCalls, [true, false]);
    assert.deepEqual(volumeCalls.at(-1), { volume: 36, muted: false });

    // Clamping out-of-range values
    assert.deepEqual(controller.setAudio({ volume: 180 }), {
      volume: 100,
      muted: false,
    });
    assert.deepEqual(controller.setAudio({ volume: -5 }), {
      volume: 0,
      muted: false,
    });

    // Reapply on did-finish-load / did-navigate
    const prevMuteLen = muteCalls.length;
    const prevVolLen = volumeCalls.length;
    controller.reapplyAudio();
    assert.equal(muteCalls.length, prevMuteLen + 1);
    assert.equal(volumeCalls.length, prevVolLen + 1);
    assert.equal(muteCalls.at(-1), false);
    assert.deepEqual(volumeCalls.at(-1), { volume: 0, muted: false });
  });

  it("keeps GameViewAdapter audio methods optional for backward compatibility", () => {
    const minimalAdapter: GameViewAdapter = {
      setBounds() {},
      setZoomFactor() {},
      setVisible() {},
      reload() {},
      openDevTools() {},
    };
    const controller = new GameViewController(minimalAdapter, { isDevMode: true });
    assert.deepEqual(controller.setAudio({ volume: 50, muted: true }), {
      volume: 50,
      muted: true,
    });
    controller.reapplyAudio();
  });

  it("wires setGameAudio IPC in preload.cts, sandbox-safe game-preload.cts, and WebContentsView audio in main.ts", async () => {
    const [preloadSource, gamePreloadSource, mainSource] = await Promise.all([
      fs.readFile(path.resolve(process.cwd(), "src/desktop/preload.cts"), "utf-8"),
      fs.readFile(
        path.resolve(process.cwd(), "src/desktop/game-preload.cts"),
        "utf-8",
      ),
      fs.readFile(path.resolve(process.cwd(), "src/desktop/main.ts"), "utf-8"),
    ]);

    assert.match(preloadSource, /gcw:game-audio/);
    assert.match(preloadSource, /setGameAudio/);

    assert.match(gamePreloadSource, /from\s+["']electron["']/);
    assert.match(gamePreloadSource, /webFrame\.executeJavaScript/);

    assert.match(mainSource, /game-preload\.cjs/);
    assert.match(mainSource, /loadUserSettings/);
    assert.match(mainSource, /setAudioMuted\(/);
    assert.match(mainSource, /buildSetGameAudioScript/);
    assert.match(mainSource, /gcw:game-audio/);
    assert.match(mainSource, /reapplyAudio\(/);
  });
});
