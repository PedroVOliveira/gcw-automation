import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import {
  DifficultyPreset,
  RunOutcome,
  WorkflowName,
} from "../src/core/constants.js";
import type { SingleRunResult } from "../src/core/domain.js";
import type { SessionSnapshot } from "../src/core/session-snapshot.js";
import { createUiApp, type UiApp } from "../src/ui/server.js";
import {
  createFakeSessions,
  type FakeSessionOptions,
} from "./support/fake-session.js";

interface SseEvent {
  readonly kind: string;
  readonly [key: string]: unknown;
}

const VICTORY: SingleRunResult = {
  outcome: RunOutcome.Victory,
  durationMs: 10,
};
const DEFEAT: SingleRunResult = { outcome: RunOutcome.Defeat, durationMs: 10 };

const START_BODY = {
  workflow: WorkflowName.Berkas,
  characterId: "lass",
  maxRuns: 2,
  infinite: false,
  retries: 0,
  stopOnFailure: false,
  difficulty: DifficultyPreset.Heroic,
};

let dataDir = "";

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gcw-background-"));
});

after(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function post(app: UiApp, urlPath: string, body?: unknown): Promise<void> {
  const req = Readable.from(
    body !== undefined ? [Buffer.from(JSON.stringify(body))] : [],
  ) as unknown as IncomingMessage;
  req.method = "POST";
  req.url = urlPath;
  const res = {
    writeHead() {
      return this;
    },
    end() {
      return this;
    },
  } as unknown as ServerResponse;
  await app.handleRequest(req, res);
}

async function openEvents(app: UiApp) {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = "GET";
  req.url = "/api/events";
  const events: SseEvent[] = [];
  const listeners = new Set<() => void>();
  const res = {
    writeHead() {
      return this;
    },
    write(chunk: string) {
      events.push(JSON.parse(chunk.slice("data: ".length)) as SseEvent);
      for (const listener of Array.from(listeners)) {
        listener();
      }
      return true;
    },
    end() {
      return this;
    },
  } as unknown as ServerResponse;
  await app.handleRequest(req, res);

  const waitFor = (predicate: (event: SseEvent) => boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out. Got: ${JSON.stringify(events)}`)),
        2000,
      );
      const check = (): void => {
        if (!events.some(predicate)) {
          return;
        }
        clearTimeout(timer);
        listeners.delete(check);
        resolve();
      };
      listeners.add(check);
      check();
    });

  return {
    events,
    waitFor,
    waitForIdle: async (): Promise<void> => {
      // The first event is the status sent on connect, which is already idle.
      await waitFor(
        (event) =>
          event.kind === "status" &&
          event.mode === "idle" &&
          events.indexOf(event) > 0,
      );
    },
    latestSession: (): SessionSnapshot | undefined =>
      events.findLast((event) => event.kind === "session")?.session as
        | SessionSnapshot
        | undefined,
  };
}

function createHarness(harnessOptions: FakeSessionOptions = {}) {
  const sessions = createFakeSessions(harnessOptions);
  const ends: SessionSnapshot[] = [];
  const app = createUiApp({
    dataDir,
    isPackaged: true,
    createSession: sessions.createSession,
    onSessionEnd: (snapshot) => {
      ends.push(snapshot);
    },
  });
  return { app, ends, nextRun: sessions.nextRun };
}

describe("How a session ends", () => {
  it("reports the goal as reached once every run is done", async () => {
    const harness = createHarness();
    const events = await openEvents(harness.app);
    try {
      await post(harness.app, "/api/start", START_BODY);
      (await harness.nextRun()).finish(VICTORY);
      (await harness.nextRun()).finish(VICTORY);
      await events.waitForIdle();

      assert.deepEqual(
        harness.ends.map((end) => [end.endReason, end.victories]),
        [["goal-reached", 2]],
      );
      assert.equal(events.latestSession()?.endReason, "goal-reached");
    } finally {
      await harness.app.close();
    }
  });

  const aloneCases = [
    { name: "retries are exhausted", body: { retries: 0 } },
    { name: "stopOnFailure trips", body: { retries: 3, stopOnFailure: true } },
  ];
  for (const { name, body } of aloneCases) {
    it(`reports that it stopped on its own when ${name}`, async () => {
      const harness = createHarness();
      const events = await openEvents(harness.app);
      try {
        await post(harness.app, "/api/start", { ...START_BODY, ...body });
        (await harness.nextRun()).finish(DEFEAT);
        await events.waitForIdle();

        assert.deepEqual(
          harness.ends.map((end) => [end.endReason, end.defeats]),
          [["stopped-on-its-own", 1]],
        );
      } finally {
        await harness.app.close();
      }
    });
  }

  it("keeps quiet about a recovered defeat", async () => {
    const harness = createHarness();
    const events = await openEvents(harness.app);
    try {
      await post(harness.app, "/api/start", {
        ...START_BODY,
        maxRuns: 1,
        retries: 1,
      });
      (await harness.nextRun()).finish(DEFEAT);
      (await harness.nextRun()).finish(VICTORY);
      await events.waitForIdle();

      assert.deepEqual(
        harness.ends.map((end) => end.endReason),
        ["goal-reached"],
      );
    } finally {
      await harness.app.close();
    }
  });

  it("reports that it stopped on its own after a fatal error", async () => {
    const harness = createHarness({
      prepareRoom: async () => {
        throw new Error("room is gone");
      },
    });
    const events = await openEvents(harness.app);
    try {
      await post(harness.app, "/api/start", START_BODY);
      await events.waitForIdle();

      assert.deepEqual(
        harness.ends.map((end) => end.endReason),
        ["stopped-on-its-own"],
      );
    } finally {
      await harness.app.close();
    }
  });

  it("blames server maintenance for a fatal error during it", async () => {
    let maintenance = false;
    const harness = createHarness({
      prepareRoom: async () => {
        maintenance = true;
        throw new Error("lobby is down");
      },
      isMaintenance: () => maintenance,
    });
    const events = await openEvents(harness.app);
    try {
      await post(harness.app, "/api/start", START_BODY);
      await events.waitForIdle();

      assert.equal(events.latestSession()?.endReason, "server-maintenance");
    } finally {
      await harness.app.close();
    }
  });

  it("blames server maintenance for failures during it", async () => {
    let maintenance = false;
    const harness = createHarness({ isMaintenance: () => maintenance });
    const events = await openEvents(harness.app);
    try {
      await post(harness.app, "/api/start", START_BODY);
      const run = await harness.nextRun();
      maintenance = true;
      run.finish(DEFEAT);
      await events.waitForIdle();

      assert.equal(events.latestSession()?.endReason, "server-maintenance");
    } finally {
      await harness.app.close();
    }
  });

  for (const stopPath of ["/api/stop", "/api/force-stop"]) {
    it(`reports a manual stop through ${stopPath}`, async () => {
      const harness = createHarness();
      const events = await openEvents(harness.app);
      try {
        await post(harness.app, "/api/start", START_BODY);
        const run = await harness.nextRun();
        await post(harness.app, stopPath);
        run.finish(VICTORY);
        await events.waitForIdle();

        assert.equal(events.latestSession()?.endReason, "stopped-by-user");
      } finally {
        await harness.app.close();
      }
    });
  }
});

describe("Session snapshot for the Mini Janela", () => {
  it("tells a late client who is running, which run it is on and the tallies", async () => {
    const harness = createHarness();
    try {
      await post(harness.app, "/api/start", START_BODY);
      const first = await harness.nextRun();
      first.finish(VICTORY);
      await harness.nextRun();

      const late = await openEvents(harness.app);

      assert.deepEqual(late.latestSession(), {
        characterName: "Lass",
        workflowLabel: "Covil de Berkas",
        currentRun: 2,
        targetRuns: 2,
        victories: 1,
        defeats: 0,
        failures: 0,
        endReason: null,
      });
    } finally {
      await harness.app.close();
    }
  });
});
