import type { Platform } from "../core/constants.js";

// Observed in the game: the apex of a jump is about 0.47 above the takeoff.
const JUMP_REACH_Y = 0.46;
const SAME_LEVEL_Y = 0.12;
const SURFACE_TOLERANCE_Y = 0.05;
const LEDGE_MARGIN_X = 0.08;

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

/** First edge of the path with the fewest jumps and drops. */
function firstEdge(
  platforms: readonly Platform[],
  start: Platform,
  goal: Platform,
): Edge | null {
  const visited = new Set<Platform>([start]);
  const queue: Array<{ platform: Platform; first: Edge | null }> = [
    { platform: start, first: null },
  ];
  for (const { platform, first } of queue) {
    for (const next of platforms) {
      if (visited.has(next)) {
        continue;
      }
      const edge = edgeBetween(platforms, platform, next);
      if (!edge) {
        continue;
      }
      if (next === goal) {
        return first ?? edge;
      }
      visited.add(next);
      queue.push({ platform: next, first: first ?? edge });
    }
  }
  return null;
}

/**
 * Next move towards a target on one-way platforms. "arrived" means the target
 * can be fought by walking: same platform, or level with it and within reach.
 */
export function nextRouteStep(
  platforms: readonly Platform[],
  from: Position,
  target: Position,
  reachX: number,
): RouteStep {
  const start = platformUnder(platforms, from);
  const goal = platformUnder(platforms, target);
  if (!start || !goal || start === goal) {
    return { kind: "arrived" };
  }
  const isLevel = Math.abs(goal[0] - start[0]) <= SAME_LEVEL_Y;
  if (isLevel && Math.abs(target.x - from.x) <= reachX) {
    return { kind: "arrived" };
  }
  const edge = firstEdge(platforms, start, goal);
  return edge
    ? { kind: edge.kind, takeoffX: nearestX(edge.spans, from.x) }
    : { kind: "arrived" };
}
