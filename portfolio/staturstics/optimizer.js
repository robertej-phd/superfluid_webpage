// Two response-surface steps around the analytical solution, then a holdout.
// The simulation callback returns a summarize() row in mesh order A,E,B,C,D.
import { GEOMETRIC_SOLUTION, BINOMIAL_TARGET } from './sim-core.js?v=theory-1';

export const FIT_LEVELS = Object.freeze({
  quick:    { probe: 100, check: 1000 },
  standard: { probe: 250, check: 2000 },
  precise:  { probe: 500, check: 5000 },
});

const endTarget = BINOMIAL_TARGET[0] + BINOMIAL_TARGET[4];
const baseTarget = BINOMIAL_TARGET[2];
const logit = p => Math.log(p / (1 - p));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

export function fitBudget(level) {
  const { probe, check } = FIT_LEVELS[level];
  return 9 * (probe + 2 * probe) + 2 * check;
}

// The two independent responses are the chance of an end, and the conditional
// chance of the base given a non-end. Fit local log odds against log ratios.
// Half-count correction keeps empty cells finite. Precision weighting reduces
// the influence of rare outcomes, especially far from the target.
function plane(points, counts, target) {
  let w = 0, x = 0, y = 0, z = 0;
  const rows = points.map(p => {
    const [a, b] = counts(p.row.counts);
    const weight = (a + .5) * (b + .5) / (a + b + 1);
    const v = Math.log((a + .5) / (b + .5)) - logit(target);
    w += weight;
    x += weight * p.x;
    y += weight * p.y;
    z += weight * v;
    return { ...p, v, weight };
  });
  x /= w; y /= w; z /= w;
  let xx = 0, xy = 0, yy = 0, xz = 0, yz = 0;
  for (const p of rows) {
    const dx = p.x - x, dy = p.y - y, dz = p.v - z;
    xx += p.weight * dx * dx;
    xy += p.weight * dx * dy;
    yy += p.weight * dy * dy;
    xz += p.weight * dx * dz;
    yz += p.weight * dy * dz;
  }
  const det = xx * yy - xy * xy;
  const u = (xz * yy - yz * xy) / det, v = (yz * xx - xz * xy) / det;
  return (a, b) => z + u * (a - x) + v * (b - y);
}

function axis(center, radius, min, max) {
  const lo = Math.max(-radius, Math.log(min / center));
  const hi = Math.min(radius, Math.log(max / center));
  return [lo, (lo + hi) / 2, hi];
}

function project(center, x, y) {
  const adjust = (ratio, delta, lo, hi) => Math.abs(delta) < 1e-12 ? ratio :
    +clamp(ratio * Math.exp(delta), lo, hi).toFixed(6);
  return { aspect: adjust(center.aspect, x, .25, 2.5), height: adjust(center.height, y, .2, 1.5) };
}

function refine(center, xs, ys, points) {
  const ends = plane(points, ([a,e,b,c,d]) => [a+e,b+c+d], endTarget);
  const base = plane(points, ([a,e,b,c,d]) => [c,b+d], baseTarget / (1-endTarget));
  // Minimize the fitted three-group Pearson loss inside the sampled rectangle.
  // A small deterministic grid avoids unstable extrapolation if the two
  // fitted planes are nearly parallel. No physics calls inside this loop.
  const logistic = v => 1 / (1 + Math.exp(-v));
  const offsetEnd = logit(endTarget), offsetBase = logit(baseTarget / (1-endTarget));
  function loss(x, y) {
    const pe = logistic(ends(x,y) + offsetEnd);
    const pc = (1 - pe) * logistic(base(x,y) + offsetBase);
    const de = pe - endTarget, dc = pc - baseTarget;
    return de*de/endTarget + dc*dc/baseTarget + (de+dc)**2 / (1-endTarget-baseTarget);
  }
  let best = { x:0, y:0 }, minimum = loss(0,0);
  for (let i = 0; i <= 100; i++) {
    const x = xs[0] + (xs[2] - xs[0]) * i / 100;
    for (let j = 0; j <= 100; j++) {
      const y = ys[0] + (ys[2] - ys[0]) * j / 100;
      const score = loss(x, y);
      if (score < minimum - 1e-12) {
        minimum = score;
        best = { x, y };
      }
    }
  }
  return project(center, best.x, best.y);
}

/** Fit once, then compare both fixed shapes on fresh, disjoint batches.
 * Return null on cancellation. No exploratory or partial results are saved.
 * The seed cursor reserves one new seed per throw (an upper bound on batches).
 */
export async function optimizeDie({ level, seed, simulate, onStage = () => {} }) {
  const { probe, check } = FIT_LEVELS[level];
  let cursor = 1 + (seed >>> 1);
  async function measure(shape, n) {
    const first = cursor;
    cursor += n;
    const row = await simulate(shape, n, first);
    if (!row) return null;
    if (row.rolls !== n) throw new Error('Some simulation batches failed. Retry the fit.');
    if (row.valid < .9 * n) throw new Error('More than 10% of a sample failed to settle cleanly. Check the physics settings.');
    return row;
  }
  let shape = GEOMETRIC_SOLUTION;
  for (const [stage, radius, rolls] of [['Explore', .35, probe], ['Refine', .15, 2 * probe]]) {
    onStage(stage, shape);
    const xs = axis(shape.aspect, radius, .25, 2.5);
    const ys = axis(shape.height, radius, .2, 1.5);
    const points = await Promise.all(xs.flatMap(x => ys.map(async y => ({
      x, y, row: await measure(project(shape, x, y), rolls),
    }))));
    if (points.some(p => !p.row)) return null;
    shape = refine(shape, xs, ys, points);
  }
  onStage('Validate', shape);
  const [initial, fitted] = await Promise.all([
    measure(GEOMETRIC_SOLUTION, check), measure(shape, check),
  ]);
  return initial && fitted ? { shape, initial, fitted } : null;
}
