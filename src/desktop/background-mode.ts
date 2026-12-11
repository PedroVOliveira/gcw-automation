import type { GameViewController } from "./game-view-controller.js";

export interface BackgroundModeShell {
  /** False where a tray icon would never be seen. */
  hasTray(): boolean;
  showTray(): void;
  removeTray(): void;
  hidePanel(): void;
  /** Also restores and focuses the panel. */
  showPanel(): void;
  minimizePanel(): void;
}

export type BackgroundModeAudio = Pick<
  GameViewController,
  "getAudioState" | "setAudio"
>;

const TRAY_HOST_CHECK_INTERVAL_MS = 5_000;

export class BackgroundModeController {
  private readonly shell: BackgroundModeShell;
  private readonly audio: BackgroundModeAudio;
  /** Null while the mode is off. */
  private mutedBeforeEntering: boolean | null = null;
  private trayHostCheck: ReturnType<typeof setInterval> | undefined;

  constructor(shell: BackgroundModeShell, audio: BackgroundModeAudio) {
    this.shell = shell;
    this.audio = audio;
  }

  get isActive(): boolean {
    return this.mutedBeforeEntering !== null;
  }

  enter(): void {
    if (this.isActive) {
      return;
    }
    // Without a tray, hiding the panel would leave no way back to it.
    if (!this.shell.hasTray()) {
      this.shell.minimizePanel();
      return;
    }
    // The icon comes first: if it fails, the panel is still on screen.
    this.shell.showTray();
    this.mutedBeforeEntering = this.audio.getAudioState().muted;
    this.audio.setAudio({ muted: true });
    this.shell.hidePanel();
    // A Linux tray host can go away while the panel is hidden behind its icon.
    this.trayHostCheck = setInterval(() => {
      if (!this.shell.hasTray()) {
        this.exit();
      }
    }, TRAY_HOST_CHECK_INTERVAL_MS);
  }

  exit(): void {
    const wasMuted = this.mutedBeforeEntering;
    if (wasMuted === null) {
      return;
    }
    this.mutedBeforeEntering = null;
    clearInterval(this.trayHostCheck);
    this.audio.setAudio({ muted: wasMuted });
    this.shell.showPanel();
    this.shell.removeTray();
  }

  /** Leaves the mode if it is on, and brings the panel to the front. */
  openPanel(): void {
    if (this.isActive) {
      this.exit();
      return;
    }
    this.shell.showPanel();
  }
}
