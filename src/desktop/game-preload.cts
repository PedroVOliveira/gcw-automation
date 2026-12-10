import { ipcRenderer, webFrame } from "electron";

const IPC_GAME_AUDIO_INIT = "gcw:game-audio-init";

try {
  const initScript = ipcRenderer.sendSync(IPC_GAME_AUDIO_INIT);
  if (typeof initScript === "string" && initScript.length > 0) {
    void webFrame.executeJavaScript(initScript).catch(() => {
      // Ignore if the frame is destroyed during navigation.
    });
  }
} catch {
  // Fallback re-application is handled on did-finish-load / did-navigate.
}
