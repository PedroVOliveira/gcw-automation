import type { GameViewController } from "./game-view-controller.js";

export interface BackgroundModeWindows {
  openMiniWindow(): void;
  closeMiniWindow(): void;
  focusMiniWindow(): void;
  hidePanel(): void;
  /** Also restores and focuses the panel. */
  showPanel(): void;
}

export type BackgroundModeAudio = Pick<
  GameViewController,
  "getAudioState" | "setAudio"
>;

export class BackgroundModeController {
  private readonly windows: BackgroundModeWindows;
  private readonly audio: BackgroundModeAudio;
  /** Null while the mode is off. */
  private mutedBeforeEntering: boolean | null = null;

  constructor(windows: BackgroundModeWindows, audio: BackgroundModeAudio) {
    this.windows = windows;
    this.audio = audio;
  }

  get isActive(): boolean {
    return this.mutedBeforeEntering !== null;
  }

  enter(): void {
    if (this.isActive) {
      return;
    }
    this.mutedBeforeEntering = this.audio.getAudioState().muted;
    this.audio.setAudio({ muted: true });
    this.windows.openMiniWindow();
    this.windows.hidePanel();
  }

  exit(): void {
    const wasMuted = this.mutedBeforeEntering;
    if (wasMuted === null) {
      return;
    }
    // Cleared first: closing the Mini Janela re-enters this method.
    this.mutedBeforeEntering = null;
    this.audio.setAudio({ muted: wasMuted });
    this.windows.showPanel();
    this.windows.closeMiniWindow();
  }

  focusCurrentWindow(): void {
    if (this.isActive) {
      this.windows.focusMiniWindow();
      return;
    }
    this.windows.showPanel();
  }
}
