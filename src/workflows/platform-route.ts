import type { Platform } from "../core/constants.js";

// Observed in the game: the apex of a jump is about 0.47 above the takeoff.
const JUMP_REACH_Y = 0.46;
const SAME_LEVEL_Y = 0.12;
const SURFACE_TOLERANCE_Y = 0.05;
const LEDGE_MARGIN_X = 0.08;
// One row of the game's maps: walking follows footholds this far up or down.
const STEP_HEIGHT_Y = 0.05;
const FLOAT_TOLERANCE = 1e-9;

export type RouteStep =
  | { readonly kind: "arrived" }
  | { readonly kind: "jump"; readonly takeoffX: number }
  | { readonly kind: "drop"; readonly takeoffX: number };

interface Position {
  readonly x: number;
  readonly y: number;
}

type Span = readonly [fromX: number, toX: number];

interface Edge {
  readonly to: Platform;
  readonly kind: "jump" | "drop";
  readonly spans: readonly Span[];
}

/** Platforms a walking character moves between without jumping or dropping. */
type Surface = ReadonlySet<Platform>;

interface PendingSurface {
  readonly surface: Surface;
  readonly first: Edge | null;
}

function isStepApart(
  [height, fromX, toX]: Platform,
  [otherHeight, otherFromX, otherToX]: Platform,
): boolean {
  return (
    Math.abs(height - otherHeight) <= STEP_HEIGHT_Y + FLOAT_TOLERANCE &&
    fromX <= otherToX &&
    otherFromX <= toX
  );
}

function surfaceOf(
  platforms: readonly Platform[],
  platform: Platform,
): Surface {
  const surface = new Set<Platform>([platform]);
  // A set also iterates over what is added during the loop.
  for (const member of surface) {
    for (const other of platforms) {
      if (isStepApart(member, other)) {
        surface.add(other);
      }
    }
  }
  return surface;
}

function platformUnder(
  platforms: readonly Platform[],
  { x, y }: Position,
): Platform | null {
  return platforms.reduce<Platform | null>((best, platform) => {
    const [height, fromX, toX] = platform;
    const isUnder =
      height <= y + SURFACE_TOLERANCE_Y && x >= fromX && x <= toX;
    return isUnder && (!best || height > best[0]) ? platform : best;
  }, null);
}

function subtract(spans: readonly Span[], [fromX, toX]: Span): Span[] {
  return spans.flatMap(([left, right]) => {
    const rest: Span[] = [
      [left, Math.min(right, fromX)],
      [Math.max(left, toX), right],
    ];
    return rest.filter(([start, end]) => end > start);
  });
}

/** Where on `from` a single jump or drop-through ends up on `to`. */
function edgeBetween(
  platforms: readonly Platform[],
  from: Platform,
  to: Platform,
): Edge | null {
  const rise = to[0] - from[0];
  if (rise === 0 || rise > JUMP_REACH_Y) {
    return null;
  }
  const overlap: Span = [Math.max(from[1], to[1]), Math.min(from[2], to[2])];
  let spans: readonly Span[] = [overlap];
  if (rise < 0) {
    for (const [height, fromX, toX] of platforms) {
      if (height < from[0] && height > to[0]) {
        spans = subtract(spans, [fromX, toX]);
      }
    }
  }
  const wideEnough = spans.filter(
    ([start, end]) => end - start > 2 * LEDGE_MARGIN_X,
  );
  return wideEnough.length > 0
    ? { to, kind: rise > 0 ? "jump" : "drop", spans: wideEnough }
    : null;
}

function nearestX(spans: readonly Span[], x: number): number {
  return spans
    .map(([fromX, toX]) =>
      Math.min(Math.max(x, fromX + LEDGE_MARGIN_X), toX - LEDGE_MARGIN_X),
    )
    .reduce((best, candidate) =>
      Math.abs(candidate - x) < Math.abs(best - x) ? candidate : best,
    );
}

/** The jumps or drops from anywhere on `surface` that end up on `to`. */
function edgeFromSurface(
  platforms: readonly Platform[],
  surface: Surface,
  to: Platform,
): Edge | null {
  const edges = [...surface]
    .map((from) => edgeBetween(platforms, from, to))
    .filter((edge) => edge !== null);
  const [edge] = edges;
  if (!edge) {
    return null;
  }
  const spans = edges
    .filter((other) => other.kind === edge.kind)
    .flatMap((other) => other.spans);
  return { ...edge, spans };
}

/** First edge of the path with the fewest jumps and drops. */
function firstEdge(
  platforms: readonly Platform[],
  start: Surface,
  goal: Platform,
): Edge | null {
  const visited = new Set<Platform>(start);
  const queue: PendingSurface[] = [{ surface: start, first: null }];
  for (const { surface, first } of queue) {
    for (const next of platforms) {
      if (visited.has(next)) {
        continue;
      }
      const edge = edgeFromSurface(platforms, surface, next);
      if (!edge) {
        continue;
      }
      const reached = surfaceOf(platforms, next);
      if (reached.has(goal)) {
        return first ?? edge;
      }
      for (const platform of reached) {
        visited.add(platform);
      }
      queue.push({ surface: reached, first: first ?? edge });
    }
  }
  return null;
}

/**
 * Next move towards a target on one-way platforms. "arrived" means the target
 * can be fought by walking: same surface, or level with it and within reach.
 */
export function nextRouteStep(
  platforms: readonly Platform[],
  from: Position,
  target: Position,
  reachX: number,
): RouteStep {
  const start = platformUnder(platforms, from);
  const goal = platformUnder(platforms, target);
  if (!start || !goal) {
    return { kind: "arrived" };
  }
  const surface = surfaceOf(platforms, start);
  if (surface.has(goal)) {
    return { kind: "arrived" };
  }
  const isLevel = Math.abs(goal[0] - start[0]) <= SAME_LEVEL_Y;
  if (isLevel && Math.abs(target.x - from.x) <= reachX) {
    return { kind: "arrived" };
  }
  const edge = firstEdge(platforms, surface, goal);
  return edge
    ? { kind: edge.kind, takeoffX: nearestX(edge.spans, from.x) }
    : { kind: "arrived" };
}
