/*
 * Ink Wash — the ghost cursor. Pure
 * TypeScript, no DOM, no WebGL. While nobody hovers, the engine feeds the
 * brush from this "hand" instead of the pointer, so the page is never empty
 * and the ghost's trail is exactly what a visitor's cursor would leave.
 *
 * A gesture is a Catmull-Rom curve through 4–6 seeded waypoints that sweeps
 * across the frame along its long side, travelled on a minimum-jerk profile
 * (10t³ − 15t⁴ + 6t⁵): it sets off slowly (a thick, wet start), speeds up
 * through the middle (thin, dry-brush streaks) and settles at the end — the
 * way a hand moves a mouse. Positions are in frame units (x 0..aspect,
 * y 0..1 upwards). Seeded (mulberry32): the same seed draws the same
 * gestures. Nothing is allocated per sample.
 */

const MAX_POINTS = 6;

const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export interface Ghost {
  /** Plan the next gesture for a frame of this aspect; returns its length, ms. */
  plan: (aspect: number) => number;
  /** The hand's position `ms` into the current gesture → `out` [x, y]. False once it has ended. */
  sample: (ms: number, out: Float32Array) => boolean;
  /** Start the seeded sequence again. */
  reset: (seed: number) => void;
}

export const createGhost = (seed: number): Ghost => {
  let rand = mulberry32(seed * 13 + 5);
  const px = new Float64Array(MAX_POINTS + 2);
  const py = new Float64Array(MAX_POINTS + 2);
  let count = 0;
  let duration = 1;
  let flip = false;

  const plan = (aspect: number): number => {
    const n = 4 + Math.floor(rand() * 3); // waypoints
    const wide = aspect >= 1;
    // Along the long side, alternating direction, from near one edge to near the other.
    flip = rand() < 0.5 ? !flip : flip;
    const long = wide ? aspect : 1;
    const short = wide ? 1 : aspect;
    let lane = 0.25 + 0.5 * rand();
    let swing = (0.18 + 0.16 * rand()) * (rand() < 0.5 ? -1 : 1);
    let length = 0;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      let a = (0.08 + 0.84 * t + (rand() - 0.5) * 0.08) * long;
      if (flip) a = long - a;
      // A lazy S: the lane wanders, the swing alternates and fades.
      lane = Math.min(0.85, Math.max(0.15, lane + (rand() - 0.5) * 0.22));
      const b = (lane + swing * Math.sin(t * Math.PI * (1.2 + rand() * 0.6))) * short;
      swing *= -0.85;
      const x = wide ? a : b;
      const y = wide ? b : a;
      px[i + 1] = x;
      py[i + 1] = y;
      if (i > 0) length += Math.hypot(x - px[i], y - py[i]);
    }
    // Phantom end points for the spline (reflected).
    px[0] = 2 * px[1] - px[2];
    py[0] = 2 * py[1] - py[2];
    px[n + 1] = 2 * px[n] - px[n - 1];
    py[n + 1] = 2 * py[n] - py[n - 1];
    count = n;
    // A calm hand: ~0.4–0.6 frame heights a second on average (thick, wet strokes
    // at the slow ends, thinner through the middle).
    duration = Math.max(1400, (length / (0.4 + 0.2 * rand())) * 1000);
    return duration;
  };

  const sample = (ms: number, out: Float32Array): boolean => {
    if (count < 2) return false;
    const t = Math.min(1, Math.max(0, ms / duration));
    const e = t * t * t * (10 - 15 * t + 6 * t * t);
    const u = e * (count - 1);
    const i = Math.min(count - 2, Math.floor(u));
    const f = u - i;
    // Catmull-Rom over p[i] .. p[i+3] (with the phantom ends, index + 0..3).
    const f2 = f * f;
    const f3 = f2 * f;
    const c0 = -0.5 * f3 + f2 - 0.5 * f;
    const c1 = 1.5 * f3 - 2.5 * f2 + 1;
    const c2 = -1.5 * f3 + 2 * f2 + 0.5 * f;
    const c3 = 0.5 * f3 - 0.5 * f2;
    out[0] = c0 * px[i] + c1 * px[i + 1] + c2 * px[i + 2] + c3 * px[i + 3];
    out[1] = c0 * py[i] + c1 * py[i + 1] + c2 * py[i + 2] + c3 * py[i + 3];
    return ms < duration;
  };

  const reset = (next: number) => {
    rand = mulberry32(next * 13 + 5);
    count = 0;
    flip = false;
  };

  return { plan, sample, reset };
};
