import { ipcRenderer, webFrame } from "electron";

// A sandboxed preload cannot import local modules, so main sends the script.
const script: unknown = ipcRenderer.sendSync("gcw:game-ws-bridge-script");
if (typeof script === "string") {
  void webFrame.executeJavaScript(script);
}
