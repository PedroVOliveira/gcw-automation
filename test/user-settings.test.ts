import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { resolveCharacter } from "../src/characters/registry.js";
import {
  DifficultyPreset,
  KeymapPreset,
  WorkflowName,
} from "../src/core/constants.js";
import type { Keybindings, UserSettings } from "../src/core/domain.js";
import {
  createUiServer,
  type UiServerInstance,
} from "../src/ui/server.js";

interface SettingsApiResponse {
  readonly settings: UserSettings;
  readonly defaults?: UserSettings;
  readonly isDevMode?: boolean;
  readonly error?: string;
}

interface HttpDispatchResult {
  readonly status: number;
  readonly headers: Record<string, string | number | readonly string[]>;
  readonly text: string;
  readonly json: <T>() => T;
}

const activeServers: UiServerInstance[] = [];
const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-settings-test-"));
  tempDirs.push(dir);
  return dir;
}

function bootServer(dataDir: string): UiServerInstance {
  const app = createUiServer({ dataDir });
  activeServers.push(app);
  return app;
}

async function dispatchHttp(
  app: UiServerInstance,
  method: string,
  urlPath: string,
  body?: string,
): Promise<HttpDispatchResult> {
  const reqStream = Readable.from(body !== undefined ? [Buffer.from(body, "utf-8")] : []);
  const req = Object.assign(reqStream, {
    method,
    url: urlPath,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
  }) as unknown as IncomingMessage;

  let status = 200;
  let headers: Record<string, string | number | readonly string[]> = {};
  const chunks: Buffer[] = [];

  const res = {
    writeHead(
      code: number,
      hdrs?: Record<string, string | number | readonly string[]>,
    ) {
      status = code;
      if (hdrs) {
        headers = { ...headers, ...hdrs };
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

  await app.request(req, res);
  const text = Buffer.concat(chunks).toString("utf-8");

  return {
    status,
    headers,
    text,
    json: <T>() => JSON.parse(text) as T,
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) {
      await server.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("UserSettings & Keybindings HTTP API (/api/settings)", () => {
  it("returns default Arrow keys + Q/W potions when no settings file exists", async () => {
    const dataDir = await makeTempDataDir();
    const app = bootServer(dataDir);

    const res = await dispatchHttp(app, "GET", "/api/settings");
    assert.equal(res.status, 200);
    const body = res.json<SettingsApiResponse>();

    assert.deepEqual(body.settings.keybindings, {
      left: "ArrowLeft",
      right: "ArrowRight",
      up: "ArrowUp",
      down: "ArrowDown",
      hpKey: "KeyQ",
      hpEnabled: true,
      mpKey: "KeyW",
      mpEnabled: true,
    });
    assert.equal(body.settings.workflow, WorkflowName.Berkas);
    assert.equal(body.settings.characterId, "lass");
    assert.equal(body.settings.difficulty, DifficultyPreset.Heroic);
    assert.equal(body.settings.maxRuns, 2);
    assert.equal(body.settings.retries, 2);
    assert.equal(body.settings.infinite, false);
    assert.equal(body.settings.stopOnFailure, false);
    assert.equal(body.settings.tutorialSeen, false);
    assert.equal(body.settings.audioVolume, 100);
    assert.equal(body.settings.audioMuted, false);
  });

  it("persists custom keybindings and execution settings across server restarts", async () => {
    const dataDir = await makeTempDataDir();
    const app1 = bootServer(dataDir);

    const updatePayload = {
      workflow: WorkflowName.Altar,
      characterId: "arme",
      difficulty: DifficultyPreset.Master,
      maxRuns: 5,
      retries: 1,
      infinite: true,
      stopOnFailure: true,
      keybindings: {
        left: "KeyA",
        right: "KeyD",
        up: "KeyW",
        down: "KeyS",
        hpKey: "Digit1",
        hpEnabled: false,
        mpKey: "Digit2",
        mpEnabled: true,
      },
    };

    const putRes = await dispatchHttp(
      app1,
      "PUT",
      "/api/settings",
      JSON.stringify(updatePayload),
    );
    assert.equal(putRes.status, 200);
    const putBody = putRes.json<SettingsApiResponse>();
    assert.deepEqual(putBody.settings.keybindings, updatePayload.keybindings);
    assert.equal(putBody.settings.workflow, WorkflowName.Altar);
    assert.equal(putBody.settings.characterId, "arme");

    const rawFile = await fs.readFile(
      path.join(dataDir, "user-settings.json"),
      "utf-8",
    );
    const onDisk = JSON.parse(rawFile) as UserSettings;
    assert.deepEqual(onDisk.keybindings, updatePayload.keybindings);

    // Close first server and create a fresh instance pointing to the same dataDir
    await app1.close();
    activeServers.pop();

    const app2 = bootServer(dataDir);
    const getRes = await dispatchHttp(app2, "GET", "/api/settings");
    assert.equal(getRes.status, 200);
    const getBody = getRes.json<SettingsApiResponse>();

    assert.deepEqual(getBody.settings, {
      ...updatePayload,
      tutorialSeen: false,
      audioVolume: 100,
      audioMuted: false,
    });
  });

  it("supports partial updates and resetting keybindings back to defaults", async () => {
    const dataDir = await makeTempDataDir();
    const app = bootServer(dataDir);

    // Customize keybindings and workflow
    await dispatchHttp(
      app,
      "PUT",
      "/api/settings",
      JSON.stringify({
        workflow: WorkflowName.Calnat,
        keybindings: {
          left: "KeyJ",
          right: "KeyL",
          up: "KeyI",
          down: "KeyK",
          hpKey: "Digit3",
          hpEnabled: false,
          mpKey: "Digit4",
          mpEnabled: false,
        },
      }),
    );

    // Partial update of tutorialSeen should keep customized keybindings & workflow
    const partialRes = await dispatchHttp(
      app,
      "PUT",
      "/api/settings",
      JSON.stringify({ tutorialSeen: true }),
    );
    assert.equal(partialRes.status, 200);
    const partialBody = partialRes.json<SettingsApiResponse>();
    assert.equal(partialBody.settings.tutorialSeen, true);
    assert.equal(partialBody.settings.workflow, WorkflowName.Calnat);
    assert.equal(partialBody.settings.keybindings.left, "KeyJ");

    // Reset keybindings using defaults returned by GET /api/settings
    const initialGet = (
      await dispatchHttp(app, "GET", "/api/settings")
    ).json<SettingsApiResponse>();
    assert.ok(initialGet.defaults, "GET /api/settings should expose defaults");

    const resetRes = await dispatchHttp(
      app,
      "PUT",
      "/api/settings",
      JSON.stringify({ keybindings: initialGet.defaults.keybindings }),
    );
    assert.equal(resetRes.status, 200);
    const resetBody = resetRes.json<SettingsApiResponse>();

    assert.deepEqual(resetBody.settings.keybindings, {
      left: "ArrowLeft",
      right: "ArrowRight",
      up: "ArrowUp",
      down: "ArrowDown",
      hpKey: "KeyQ",
      hpEnabled: true,
      mpKey: "KeyW",
      mpEnabled: true,
    });
    // Non-keybinding settings remain preserved
    assert.equal(resetBody.settings.workflow, WorkflowName.Calnat);
    assert.equal(resetBody.settings.tutorialSeen, true);
  });

  it("rejects invalid payloads with 400 and does not corrupt persisted settings", async () => {
    const dataDir = await makeTempDataDir();
    const app = bootServer(dataDir);

    const invalidCases: unknown[] = [
      { keybindings: { left: "" } },
      { keybindings: { hpEnabled: "yes" } },
      { workflow: "unknown-dungeon" },
      { characterId: "nonexistent-hero" },
      { maxRuns: 0 },
      { retries: -1 },
    ];

    for (const payload of invalidCases) {
      const res = await dispatchHttp(
        app,
        "PUT",
        "/api/settings",
        JSON.stringify(payload),
      );
      assert.equal(
        res.status,
        400,
        `Expected 400 for invalid payload: ${JSON.stringify(payload)}`,
      );
    }

    const malformedRes = await dispatchHttp(
      app,
      "PUT",
      "/api/settings",
      "{not-valid-json",
    );
    assert.equal(malformedRes.status, 400);
  });

  it("falls back to defaults if user-settings.json is corrupted on disk", async () => {
    const dataDir = await makeTempDataDir();
    await fs.writeFile(
      path.join(dataDir, "user-settings.json"),
      "{corrupted-json",
      "utf-8",
    );

    const app = bootServer(dataDir);
    const res = await dispatchHttp(app, "GET", "/api/settings");
    assert.equal(res.status, 200);
    const body = res.json<SettingsApiResponse>();
    assert.equal(body.settings.keybindings.left, "ArrowLeft");
    assert.equal(body.settings.keybindings.hpKey, "KeyQ");
  });

  it("serves the dashboard HTML with keybindings capture controls and reset button", async () => {
    const dataDir = await makeTempDataDir();
    const app = bootServer(dataDir);

    const res = await dispatchHttp(app, "GET", "/");
    assert.equal(res.status, 200);
    assert.match(res.text, /data-keybind="left"/);
    assert.match(res.text, /data-keybind="right"/);
    assert.match(res.text, /data-keybind="up"/);
    assert.match(res.text, /data-keybind="down"/);
    assert.match(res.text, /data-keybind="hpKey"/);
    assert.match(res.text, /data-keybind="mpKey"/);
    assert.match(res.text, /id="hpEnabledCheckbox"/);
    assert.match(res.text, /id="mpEnabledCheckbox"/);
    assert.match(res.text, /id="resetKeybindingsBtn"/);
    assert.doesNotMatch(res.text, /id="keymapSelect"/);
  });
});

describe("CombatProfile resolution with custom Keybindings", () => {
  it("applies custom movement and enabled potion keys while preserving thresholds", () => {
    const custom: Keybindings = {
      left: "KeyA",
      right: "KeyD",
      up: "KeyW",
      down: "KeyS",
      hpKey: "Digit1",
      hpEnabled: true,
      mpKey: "Digit2",
      mpEnabled: true,
    };

    const character = resolveCharacter("lass", custom);
    assert.deepEqual(character.combatProfile.movement, {
      left: "KeyA",
      right: "KeyD",
      up: "KeyW",
      down: "KeyS",
    });
    assert.equal(character.combatProfile.hpPotionKey, "Digit1");
    assert.equal(character.combatProfile.mpPotionKey, "Digit2");
    assert.equal(character.combatProfile.hpPotionThreshold, 0.7);
    assert.equal(character.combatProfile.mpPotionThreshold, 2.5);
  });

  it("omits hpPotionKey and/or mpPotionKey when independently disabled", () => {
    const hpDisabled: Keybindings = {
      left: "ArrowLeft",
      right: "ArrowRight",
      up: "ArrowUp",
      down: "ArrowDown",
      hpKey: "KeyQ",
      hpEnabled: false,
      mpKey: "KeyW",
      mpEnabled: true,
    };
    const charNoHp = resolveCharacter("elesis", hpDisabled);
    assert.equal("hpPotionKey" in charNoHp.combatProfile, false);
    assert.equal(charNoHp.combatProfile.hpPotionKey, undefined);
    assert.equal(charNoHp.combatProfile.mpPotionKey, "KeyW");

    const mpDisabled: Keybindings = {
      ...hpDisabled,
      hpEnabled: true,
      mpEnabled: false,
    };
    const charNoMp = resolveCharacter("lire", mpDisabled);
    assert.equal(charNoMp.combatProfile.hpPotionKey, "KeyQ");
    assert.equal("mpPotionKey" in charNoMp.combatProfile, false);
    assert.equal(charNoMp.combatProfile.mpPotionKey, undefined);

    const bothDisabled: Keybindings = {
      ...hpDisabled,
      hpEnabled: false,
      mpEnabled: false,
    };
    const charNoPotions = resolveCharacter("ryan", bothDisabled);
    assert.equal("hpPotionKey" in charNoPotions.combatProfile, false);
    assert.equal("mpPotionKey" in charNoPotions.combatProfile, false);
  });

  it("remains backwards-compatible with CLI KeymapPreset values", () => {
    const customPlChar = resolveCharacter("lass", KeymapPreset.CustomPL);
    assert.deepEqual(customPlChar.combatProfile.movement, {
      left: "KeyL",
      right: "Quote",
      up: "KeyP",
      down: "Semicolon",
    });
    assert.equal(customPlChar.combatProfile.hpPotionKey, "KeyQ");
    assert.equal(customPlChar.combatProfile.mpPotionKey, "KeyW");

    const arrowsChar = resolveCharacter("ronan", KeymapPreset.Arrows);
    assert.deepEqual(arrowsChar.combatProfile.movement, {
      left: "ArrowLeft",
      right: "ArrowRight",
      up: "ArrowUp",
      down: "ArrowDown",
    });
    assert.equal(arrowsChar.combatProfile.hpPotionKey, "KeyQ");
    assert.equal(arrowsChar.combatProfile.mpPotionKey, "KeyW");
  });
});
