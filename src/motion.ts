// Pointer geometry and timing. Pure: randomness is injected.
import { gaussian, triangular, uniform, type Rand } from "./random.ts";

export interface Point {
  x: number;
  y: number;
}
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export interface PathStep extends Point {
  at: number;
}
export interface WheelStep {
  dx: number;
  dy: number;
  /** Pause before this step (ms). */
  wait: number;
}

/** How long a click holds the button (ms). */
export const CLICK_HOLD = [60, 140] as const;
/** How long the pointer pauses on target before pressing the button (ms). */
export const HOVER_DWELL = [45, 160] as const;
/** Farthest a chosen point may be from where the client aimed (px). */
const AIM_RADIUS = 40;
/** Minimum distance (px) before a move can mildly overshoot and correct. */
const OVERSHOOT_MIN_PX = 180;
const OVERSHOOT_CHANCE = 0.25;

/** Bounding rectangle of a DOM.getBoxModel quad. */
export function quadRect(quad: number[]): Rect {
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!], ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

export const center = (r: Rect): Point => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 });
export const contains = (r: Rect, p: Point) => p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;

export function intersect(a: Rect, b: Rect): Rect | undefined {
  const r = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
  return r.left <= r.right && r.top <= r.bottom ? r : undefined;
}

/** The middle half of a box in each direction, at most `maxHalf` px from its centre. */
export function centralArea(r: Rect, maxHalf = AIM_RADIUS): Rect {
  const c = center(r);
  const hx = Math.min((r.right - r.left) / 4, maxHalf), hy = Math.min((r.bottom - r.top) / 4, maxHalf);
  return { left: c.x - hx, top: c.y - hy, right: c.x + hx, bottom: c.y + hy };
}

/** A random integer point in `area`, clustered towards its middle; undefined when the area holds no integer point. */
export function pickPoint(area: Rect, rand: Rand): Point | undefined {
  const [x0, x1, y0, y1] = [Math.ceil(area.left), Math.floor(area.right), Math.ceil(area.top), Math.floor(area.bottom)];
  if (x0 > x1 || y0 > y1) return undefined;
  return { x: Math.round(triangular(rand, x0, x1)), y: Math.round(triangular(rand, y0, y1)) };
}

/** Where a person would point when aiming at `aim` inside `box`: a random integer point in the box's central area, near the aim. */
export function aimPoint(box: Rect, aim: Point, rand: Rand): Point | undefined {
  const near = { left: aim.x - AIM_RADIUS, top: aim.y - AIM_RADIUS, right: aim.x + AIM_RADIUS, bottom: aim.y + AIM_RADIUS };
  const area = intersect(centralArea(box), near);
  return area && pickPoint(area, rand);
}

/**
 * A human-like pointer path from `from` to `to`: duration grows with distance (100-750 ms), a step every
 * 8-16 ms, asymmetric Fitts velocity profile (peaking in the first half), a slight skewed/S curve, small jitter,
 * and an occasional mild overshoot with a short corrective submovement on long moves. Integer points; the last
 * one is exactly `to`.
 */
export function planPath(from: Point, to: Point, rand: Rand): PathStep[] {
  const dx = to.x - from.x, dy = to.y - from.y, distance = Math.hypot(dx, dy);
  if (distance < 2) return [{ ...to, at: 0 }];
  const ux = dx / distance, uy = dy / distance;
  const nx = -uy, ny = ux;
  const same = (a: Point | undefined, b: Point) => a?.x === b.x && a.y === b.y;
  const mj = (u: number) => u * u * u * (10 - 15 * u + 6 * u * u);

  let mid: Point | undefined;
  let corr = 0;
  if (distance >= OVERSHOOT_MIN_PX && rand() < OVERSHOOT_CHANCE) {
    const over = uniform(rand, 4, Math.min(14, distance * 0.04));
    const lat = uniform(rand, -3, 3);
    const candidate = { x: Math.round(to.x + ux * over + nx * lat), y: Math.round(to.y + uy * over + ny * lat) };
    if (!same(candidate, to)) {
      mid = candidate;
      corr = uniform(rand, 50, 110);
    }
  }

  const end1 = mid ?? to;
  const dx1 = end1.x - from.x, dy1 = end1.y - from.y, dist1 = Math.hypot(dx1, dy1) || 1;
  const nx1 = -dy1 / dist1, ny1 = dx1 / dist1;
  // With overshoot the total lasts at most 734 + 16 ms; without, at most 684 + 16 ms.
  const maxD1 = mid ? 734 - corr : 684;
  const d1 = Math.min(maxD1, Math.max(100, (100 + distance * 0.55) * uniform(rand, 0.85, 1.15)));
  const gamma = uniform(rand, 0.58, 0.82);
  const bend = uniform(rand, -1, 1) * Math.min(distance * 0.12, 50);
  const bend2 = uniform(rand, -0.22, 0.22) * Math.abs(bend);
  const steps: PathStep[] = [];

  let t = uniform(rand, 8, 16);
  for (; t < d1; t += uniform(rand, 8, 16)) {
    const s = t / d1;
    const u = s ** gamma;
    const eased = mj(u);
    const curve = 4 * u * (1 - u) * bend + bend2 * Math.sin(2 * Math.PI * u);
    const jitter = 0.6 * (1 - s);
    const p = {
      x: Math.round(from.x + dx1 * eased + nx1 * curve + gaussian(rand) * jitter),
      y: Math.round(from.y + dy1 * eased + ny1 * curve + gaussian(rand) * jitter),
      at: t,
    };
    if (!same(steps.at(-1), p) && !same(end1, p)) steps.push(p);
  }

  if (mid) {
    if (!same(steps.at(-1), mid)) steps.push({ ...mid, at: t });
    const t0 = t;
    const cdx = to.x - mid.x, cdy = to.y - mid.y;
    for (t += uniform(rand, 8, 16); t - t0 < corr; t += uniform(rand, 8, 16)) {
      const s = (t - t0) / corr;
      const eased = mj(s);
      const jitter = 0.25 * (1 - s);
      const p = {
        x: Math.round(mid.x + cdx * eased + gaussian(rand) * jitter),
        y: Math.round(mid.y + cdy * eased + gaussian(rand) * jitter),
        at: t,
      };
      if (!same(steps.at(-1), p) && !same(to, p)) steps.push(p);
    }
  }

  steps.push({ ...to, at: t });
  return steps;
}

/** Splits a wheel delta larger than 120 px into 80-120 px steps with 30-90 ms between them. */
export function planWheel(dx: number, dy: number, rand: Rand): WheelStep[] {
  const total = Math.max(Math.abs(dx), Math.abs(dy));
  if (total <= 120) return [{ dx, dy, wait: 0 }];
  // A step count whose average step is 80-120 px, then jitter that keeps each step in that range.
  const fewest = Math.ceil(total / 120), most = Math.max(fewest, Math.floor(total / 80));
  const n = fewest + Math.floor(rand() * (most - fewest + 1)), mean = total / n;
  const spread = Math.max(0, Math.min(mean - 80, 120 - mean, 15)) / 2;
  const jitter = Array.from({ length: n }, () => uniform(rand, -spread, spread));
  const centre = jitter.reduce((a, b) => a + b, 0) / n;
  const steps: WheelStep[] = [];
  let share = 0, sx = 0, sy = 0;
  jitter.forEach((j, i) => {
    share += (mean + j - centre) / total;
    const last = i === n - 1;
    const x = last ? dx - sx : Math.round(dx * share) - sx, y = last ? dy - sy : Math.round(dy * share) - sy;
    sx += x;
    sy += y;
    steps.push({ dx: x, dy: y, wait: i ? uniform(rand, 30, 90) : 0 });
  });
  return steps;
}
