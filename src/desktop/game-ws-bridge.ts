export const GAME_WS_BRIDGE_CHANNEL = "gcw:game-ws-bridge-script";

/**
 * Runs in the game page before its own scripts. Keeps the WebSocket history so
 * that a Playwright client connecting later can rebuild the room/match state.
 */
export const GAME_WS_BRIDGE_SCRIPT = String.raw`
(() => {
  if (window.__gcwWsBridge || typeof window.WebSocket !== "function") {
    return;
  }
  const MAX_EVENT_FRAMES = 500;
  const STICKY_KINDS = ["stage", "dungeonMpState", "st", "mons", "portal", "win"];
  // High-frequency kinds only need their latest value.
  const STICKY_ONLY_KINDS = ["st", "mons"];

  let seq = 0;
  let latestRoomRaw = null;
  let latestMatchFrames = {};
  let frames = [];

  const record = (dir, payload) => {
    if (typeof payload !== "string") {
      return;
    }
    let messages;
    try {
      const parsed = JSON.parse(payload);
      messages = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return;
    }
    messages = messages.filter((msg) => msg && (msg.t === "room" || msg.t === "g"));
    if (messages.length === 0) {
      return;
    }
    seq += 1;
    const frame = { seq, dir, payload };
    let keepAsEvent = false;
    for (const msg of messages) {
      if (msg.t === "room") {
        latestRoomRaw = frame;
        // Back in the waiting room: the previous match must not be replayed.
        if (!msg.room || msg.room.state === "waiting") {
          latestMatchFrames = {};
          frames = [];
        }
        continue;
      }
      if (STICKY_KINDS.includes(msg.k)) {
        latestMatchFrames[msg.k] = frame;
      }
      if (!STICKY_ONLY_KINDS.includes(msg.k)) {
        keepAsEvent = true;
      }
    }
    if (keepAsEvent) {
      frames.push(frame);
      if (frames.length > MAX_EVENT_FRAMES) {
        frames.shift();
      }
    }
  };

  const bridgeId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  window.__gcwWsBridge = {
    snapshot: () => ({ bridgeId, latestRoomRaw, latestMatchFrames, frames }),
  };

  window.WebSocket = new Proxy(window.WebSocket, {
    construct(target, args, newTarget) {
      const socket = Reflect.construct(target, args, newTarget);
      socket.addEventListener("message", (event) => record("in", event.data));
      const nativeSend = socket.send;
      socket.send = function (data) {
        record("out", data);
        return nativeSend.call(this, data);
      };
      return socket;
    },
  });
})();
`;
