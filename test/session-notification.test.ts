import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionSnapshot } from "../src/core/session-snapshot.js";
import { buildSessionNotification } from "../src/desktop/session-notification.js";

const ENDED: SessionSnapshot = {
  characterName: "Lass",
  workflowLabel: "Covil de Berkas",
  currentRun: 3,
  targetRuns: 3,
  victories: 3,
  defeats: 1,
  failures: 0,
  endReason: "goal-reached",
};

describe("Notification at the end of a session", () => {
  it("announces a reached goal with who ran what and the tallies", () => {
    assert.deepEqual(buildSessionNotification(ENDED), {
      title: "Meta de runs concluída",
      body: "Lass · Covil de Berkas\nVitórias 3 · Derrotas 1 · Falhas 0",
    });
  });

  it("announces that the automation stopped on its own", () => {
    assert.equal(
      buildSessionNotification({ ...ENDED, endReason: "stopped-on-its-own" })
        ?.title,
      "A automação parou sozinha",
    );
  });

  it("stays silent for manual stops, maintenance and live sessions", () => {
    for (const endReason of [
      "stopped-by-user",
      "server-maintenance",
      null,
    ] as const) {
      assert.equal(buildSessionNotification({ ...ENDED, endReason }), null);
    }
  });
});
