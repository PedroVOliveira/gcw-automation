import {
  normalizeAudioVolume,
  type GameAudioState,
} from "../core/game-audio.js";
import {
  computeEmbeddedStageBounds,
  DEFAULT_LOGICAL_VIEWPORT,
  type EmbeddedStageLayout,
  type LogicalViewport,
  type StageRect,
} from "./stage-layout.js";

export interface GameViewAdapter {
  setBounds(rect: StageRect): void;
  setZoomFactor(factor: number): void;
  setVisible(visible: boolean): void;
  reload(): void;
  openDevTools(): void;
  closeDevTools?(): Promise<boolean>;
  setAudioMuted?(muted: boolean): void;
  setAudioVolume?(volume: number, muted: boolean): void;
}

export interface GameViewControllerOptions {
  readonly isDevMode: boolean;
  readonly logicalViewport?: LogicalViewport;
}

export class GameViewController {
  private readonly view: GameViewAdapter;
  private readonly isDevMode: boolean;
  private readonly logicalViewport: LogicalViewport;
  private requestedVisible = true;
  private lastLayout: EmbeddedStageLayout | null = null;
  private audioVolume = 100;
  private audioMuted = false;

  constructor(view: GameViewAdapter, options: GameViewControllerOptions) {
    this.view = view;
    this.isDevMode = options.isDevMode;
    this.logicalViewport = options.logicalViewport ?? DEFAULT_LOGICAL_VIEWPORT;
  }

  setStageBounds(container: StageRect): EmbeddedStageLayout {
    const layout = computeEmbeddedStageBounds(container, this.logicalViewport);
    this.lastLayout = layout;
    this.applyCurrentBounds();
    return layout;
  }

  setVisible(visible: boolean): void {
    this.requestedVisible = visible;
    this.applyCurrentBounds();
  }

  private applyCurrentBounds(): void {
    if (!this.requestedVisible || !this.lastLayout || this.lastLayout.isEmpty) {
      this.view.setVisible(false);
      return;
    }

    this.view.setBounds(this.lastLayout.bounds);
    this.view.setZoomFactor(this.lastLayout.zoomFactor);
    this.view.setVisible(true);
  }

  reapplyZoom(): void {
    if (!this.lastLayout || this.lastLayout.isEmpty) {
      return;
    }
    this.view.setZoomFactor(this.lastLayout.zoomFactor);
  }

  getAudioState(): GameAudioState {
    return {
      volume: this.audioVolume,
      muted: this.audioMuted,
    };
  }

  setAudio(audio: {
    readonly volume?: number;
    readonly muted?: boolean;
  }): GameAudioState {
    if (audio.volume !== undefined) {
      this.audioVolume = normalizeAudioVolume(audio.volume);
    }
    if (audio.muted !== undefined) {
      this.audioMuted = Boolean(audio.muted);
    }
    this.reapplyAudio();
    return this.getAudioState();
  }

  reapplyAudio(): void {
    this.view.setAudioMuted?.(this.audioMuted);
    this.view.setAudioVolume?.(this.audioVolume, this.audioMuted);
  }

  reload(): void {
    this.view.reload();
  }

  /** Resolves true when there was a DevTools window to close. */
  async closeDevTools(): Promise<boolean> {
    return (await this.view.closeDevTools?.()) ?? false;
  }

  openDevTools(): boolean {
    if (!this.isDevMode) {
      return false;
    }
    this.view.openDevTools();
    return true;
  }
}
