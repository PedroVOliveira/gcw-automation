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

  constructor(view: GameViewAdapter, options: GameViewControllerOptions) {
    this.view = view;
    this.isDevMode = options.isDevMode;
    this.logicalViewport = options.logicalViewport ?? DEFAULT_LOGICAL_VIEWPORT;
  }

  setStageBounds(container: StageRect): EmbeddedStageLayout {
    const layout = computeEmbeddedStageBounds(container, this.logicalViewport);
    this.lastLayout = layout;

    if (layout.isEmpty) {
      this.view.setVisible(false);
      return layout;
    }

    if (this.requestedVisible) {
      this.view.setBounds(layout.bounds);
      this.view.setZoomFactor(layout.zoomFactor);
      this.view.setVisible(true);
    } else {
      this.view.setVisible(false);
    }

    return layout;
  }

  setVisible(visible: boolean): void {
    this.requestedVisible = visible;
    if (!visible || !this.lastLayout || this.lastLayout.isEmpty) {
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

  reload(): void {
    this.view.reload();
  }

  openDevTools(): boolean {
    if (!this.isDevMode) {
      return false;
    }
    this.view.openDevTools();
    return true;
  }
}
