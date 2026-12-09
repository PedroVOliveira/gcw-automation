export interface StageRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface LogicalViewport {
  readonly width: number;
  readonly height: number;
}

export interface EmbeddedStageLayout {
  readonly bounds: StageRect;
  readonly zoomFactor: number;
  readonly isEmpty: boolean;
}

export const DEFAULT_LOGICAL_VIEWPORT: LogicalViewport = {
  width: 1280,
  height: 720,
};

export const MIN_STAGE_ZOOM_FACTOR = 0.25;

export function computeEmbeddedStageBounds(
  container: StageRect,
  logicalViewport: LogicalViewport = DEFAULT_LOGICAL_VIEWPORT,
): EmbeddedStageLayout {
  const safeX = Number.isFinite(container.x) ? container.x : 0;
  const safeY = Number.isFinite(container.y) ? container.y : 0;
  const safeWidth = Number.isFinite(container.width) ? container.width : 0;
  const safeHeight = Number.isFinite(container.height) ? container.height : 0;

  if (
    safeWidth <= 0 ||
    safeHeight <= 0 ||
    logicalViewport.width <= 0 ||
    logicalViewport.height <= 0
  ) {
    return {
      bounds: {
        x: Math.round(safeX),
        y: Math.round(safeY),
        width: 0,
        height: 0,
      },
      zoomFactor: 1,
      isEmpty: true,
    };
  }

  const scale = Math.min(
    safeWidth / logicalViewport.width,
    safeHeight / logicalViewport.height,
  );
  const fittedWidth = Math.max(
    1,
    Math.min(Math.floor(safeWidth), Math.round(logicalViewport.width * scale)),
  );
  const fittedHeight = Math.max(
    1,
    Math.min(Math.floor(safeHeight), Math.round(logicalViewport.height * scale)),
  );
  const fittedX = Math.round(safeX + (safeWidth - fittedWidth) / 2);
  const fittedY = Math.round(safeY + (safeHeight - fittedHeight) / 2);
  const zoomFactor = Math.max(
    MIN_STAGE_ZOOM_FACTOR,
    fittedWidth / logicalViewport.width,
  );

  return {
    bounds: {
      x: fittedX,
      y: fittedY,
      width: fittedWidth,
      height: fittedHeight,
    },
    zoomFactor,
    isEmpty: false,
  };
}
