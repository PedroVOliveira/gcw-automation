import { ipcRenderer, webFrame } from "electron";

// A sandboxed preload cannot import local modules, so main sends each script.
const INIT_SCRIPT_CHANNELS = [
  "gcw:game-ws-bridge-script",
  "gcw:game-audio-init",
] as const;

for (const channel of INIT_SCRIPT_CHANNELS) {
  const script: unknown = ipcRenderer.sendSync(channel);
  if (typeof script === "string" && script.length > 0) {
    void webFrame.executeJavaScript(script).catch(() => {
      // The frame may be destroyed during navigation.
    });
  }
}
