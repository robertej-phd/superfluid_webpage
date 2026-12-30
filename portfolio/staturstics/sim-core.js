// Prism dice simulator: browser/Node port of dice_sim.py.
// Physics runs in the official MuJoCo WebAssembly build (same engine and
// version as the Python study), so the model, contacts and integrator match.
// Everything here is plain JS that takes a loaded MuJoCo module `mj`.

export const DEFAULT_PARAMS = Object.freeze({
  side_mm: 16.0,        // triangle side length
  density: 1200.0,      // kg/m^3
  mu_slide: 0.35,       // sliding friction, die on table
  mu_torsion: 0.003,    // torsional friction (m)
  mu_roll: 0.0003,      // rolling friction (m)
  timeconst: 0.004,     // s, soft-contact time constant
  dampratio: 0.35,      // contact damping ratio (sets bounce)
  timestep: 0.0005,     // s
  drop_h: [0.05, 0.15], // m, lowest point above table
  v_horiz: [0.3, 1.0],  // m/s, random direction
  v_down: [0.0, 0.5],   // m/s downward
  omega: [5.0, 30.0],   // rad/s, random axis
  t_max: 6.0,           // s, give up after this
  rest_dpos: 0.0002,    // m moved per 50 ms snapshot
  rest_dang: 0.3,       // degrees turned per 50 ms snapshot
  rest_hold: 0.25,      // s continuously below thresholds
  cocked_deg: 5.0,      // face normal must be within this of -z
});

// Same variants as SENS_VARIANTS in dice_sim.py.
export const SENS_VARIANTS = [
  { key: 'baseline', name: 'baseline (μ=0.35, e≈0.43)', kw: {} },
  { key: 'lowmu', name: 'low friction (μ=0.15)', kw: { mu_slide: 0.15 } },
  { key: 'highmu', name: 'high friction (μ=0.7, felt-ish)', kw: { mu_slide: 0.7 } },
  { key: 'dead', name: 'dead table (e≈0.24)', kw: { dampratio: 0.6 } },
  { key: 'bouncy', name: 'bouncy table (e≈0.72)', kw: { dampratio: 0.15 } },
  { key: 'gentle', name: 'gentle throw', kw: { drop_h: [0.02, 0.05], v_horiz: [0.1, 0.3], omega: [2.0, 8.0] } },
  { key: 'hard', name: 'hard throw', kw: { drop_h: [0.15, 0.30], v_horiz: [1.0, 2.0], omega: [30.0, 60.0] } },
];

export const FACE_LABELS = ['end +', 'end −', 'side 1', 'side 2', 'side 3'];
export const N_FACES = 5;
export const EQUILATERAL_HEIGHT = Math.sqrt(3) / 2;
export const BINOMIAL_ORDER = Object.freeze([0, 2, 3, 4, 1]);
export const BINOMIAL_LABELS = Object.freeze(['A', 'B', 'C', 'D', 'E']);
export const BINOMIAL_TARGET = Object.freeze([1/16, 4/16, 6/16, 4/16, 1/16]);

// --------------------------------------------------------------------------
// Random numbers (seeded, so a run can be repeated)
// --------------------------------------------------------------------------

export function makeRng(seed) {
  // sfc32 seeded through splitmix32
  let s = (seed >>> 0) || 1;
  const sm = () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  let a = sm(), b = sm(), c = sm(), d = sm();
  const next = () => {
    const t = (((a + b) >>> 0) + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) >>> 0;
    return t / 4294967296;
  };
  for (let i = 0; i < 12; i++) next();
  let spare = null;
  const normal = () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0, v = 0, r = 0;
    do { u = 2 * next() - 1; v = 2 * next() - 1; r = u * u + v * v; } while (r >= 1 || r === 0);
    const f = Math.sqrt(-2 * Math.log(r) / r);
    spare = v * f;
    return u * f;
  };
  return {
    random: next,
    uniform: (lohi) => lohi[0] + (lohi[1] - lohi[0]) * next(),
    normal,
  };
}

// --------------------------------------------------------------------------
// Geometry
// --------------------------------------------------------------------------

/** Isosceles triangular prism, axis along body x, centroid at origin.
 *  heightRatio is triangle height divided by its base width.
 *  Returns { verts: [[x,y,z]x6], normals: [[x,y,z]x5] } in metres. */
export function makeTriPrism(aspect, side, heightRatio = EQUILATERAL_HEIGHT) {
  // Preserve the original equilateral mesh exactly for the reference study.
  if (heightRatio !== EQUILATERAL_HEIGHT) {
    if (!Number.isFinite(heightRatio) || heightRatio <= 0) throw new RangeError('Height ratio must be positive');
    const L = aspect * side, h = heightRatio * side;
    const tri = [[0, 0, 2*h/3], [0, -side/2, -h/3], [0, side/2, -h/3]];
    const verts = [...tri.map(v => [L/2, v[1], v[2]]), ...tri.map(v => [-L/2, v[1], v[2]])];
    const q = Math.hypot(heightRatio, 0.5);
    // Outward normals in the original face order: A, E, B, C, D.
    const normals = [[1,0,0], [-1,0,0], [0,-heightRatio/q,0.5/q], [0,0,-1], [0,heightRatio/q,0.5/q]];
    return { verts, normals };
  }
  const R = side / Math.sqrt(3);
  const L = aspect * side;
  const tri = [90, 210, 330].map((d) => {
    const a = (d * Math.PI) / 180;
    return [0, R * Math.cos(a), R * Math.sin(a)];
  });
  const verts = [
    ...tri.map((v) => [v[0] + L / 2, v[1], v[2]]),
    ...tri.map((v) => [v[0] - L / 2, v[1], v[2]]),
  ];
  const normals = [[1, 0, 0], [-1, 0, 0]];
  for (const d of [150, 270, 30]) {
    const a = (d * Math.PI) / 180;
    normals.push([0, Math.cos(a), Math.sin(a)]);
  }
  return { verts, normals };
}

export function shapeGeometry(aspect, p) {
  return makeTriPrism(aspect, p.side_mm / 1000, p.height_ratio);
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm = (a) => Math.sqrt(dot(a, a));

// Vertex ordering matches shapeGeometry; shared by the STL and preview.
export const PRISM_FACES = Object.freeze([
  [0, 1, 2], [5, 4, 3], [0, 1, 4, 3], [1, 2, 5, 4], [2, 0, 3, 5],
].map(Object.freeze));

/** Export the exact simulation geometry as a binary STL.
 * STL is unitless, so coordinates are in millimetres (the slicer convention).
 * Translate the rectangular base onto z=0 for printing. No geometry scaling,
 * chamfering, or engraving beyond the metre-to-mm unit conversion.
 */
export function exportPrismSTL(aspect, params) {
  const height = params.height_ratio ?? EQUILATERAL_HEIGHT;
  if (![aspect, params.side_mm, height].every(n => Number.isFinite(n) && n > 0)) {
    throw new RangeError('Prism dimensions must be positive finite numbers.');
  }
  const { verts, normals } = shapeGeometry(aspect, params);
  const zmin = Math.min(...verts.map(v => v[2]));
  const vertices = verts.map(([x,y,z]) => [x*1000, y*1000, Math.abs(z-zmin)<1e-12 ? 0 : (z-zmin)*1000]);
  const triangles = [];
  PRISM_FACES.forEach((face,i) => {
    for (let j=1; j<face.length-1; j++) {
      let [a,b,c] = [vertices[face[0]], vertices[face[j]], vertices[face[j+1]]];
      let n = cross(sub(b,a),sub(c,a));
      if (dot(n,normals[i]) < 0) {
        [b,c] = [c,b];
        n = n.map(x => -x);
      }
      const area2 = norm(n);
      if (!(area2 > 0)) throw new Error('Degenerate STL triangle.');
      triangles.push({normal:n.map(x => x/area2),vertices:[a,b,c]});
    }
  });
  const bytes = new Uint8Array(84 + 50 * triangles.length);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('Staturstics - solid triangular prism; coordinates in mm'), 0);
  view.setUint32(80, triangles.length, true);
  triangles.forEach((t,i) => {
    const offset = 84 + 50*i;
    [...t.normal,...t.vertices.flat()].forEach((n,j) => view.setFloat32(offset+4*j,n,true));
    view.setUint16(offset+48,0,true);
  });
  return bytes;
}

export function prismSTLFilename(aspect, params) {
  const h = params.height_ratio ?? EQUILATERAL_HEIGHT;
  const w = Number(params.side_mm.toFixed(3));
  const ratio = x => params.height_ratio == null ? x.toFixed(3)
    : x.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, '$1');
  return `Staturstics-w${w}mm-Lw${ratio(aspect)}-hw${ratio(h)}.stl`;
}

/** Fraction of the sphere each face subtends from the centroid. */
export function solidAngleFractions(verts, normals) {
  return normals.map((n) => {
    const ds = verts.map((v) => dot(v, n));
    const dmax = Math.max(...ds);
    let f = verts.filter((v, i) => Math.abs(ds[i] - dmax) < 1e-12);
    const c = [0, 1, 2].map((k) => f.reduce((s, v) => s + v[k], 0) / f.length);
    let u = sub(f[0], c);
    const lu = norm(u);
    u = u.map((x) => x / lu);
    const w = cross(n, u);
    f = f
      .map((v) => ({ v, ang: Math.atan2(dot(sub(v, c), w), dot(sub(v, c), u)) }))
      .sort((x, y) => x.ang - y.ang)
      .map((o) => o.v);
    let omega = 0;
    for (let i = 1; i < f.length - 1; i++) {
      const a = f[0], b = f[i], cc = f[i + 1];
      const num = dot(a, cross(b, cc));
      const la = norm(a), lb = norm(b), lc = norm(cc);
      const den = la * lb * lc + dot(a, b) * lc + dot(a, cc) * lb + dot(b, cc) * la;
      omega += 2 * Math.atan2(Math.abs(num), den);
    }
    return omega / (4 * Math.PI);
  });
}

export function solidAngleEnd(aspect) {
  const g = makeTriPrism(aspect, 1);
  const sa = solidAngleFractions(g.verts, g.normals);
  return sa[0] + sa[1];
}

/** Quasistatic probabilities in A–E order for uniformly random orientations.
 * For this homogeneous prism every face is stable and every vertex unstable.
 * Hence the attraction basins are the faces' solid angles (Baktash et al.,
 * Putting Rigid Bodies to Rest, §2.4.1). Overall scale cancels.
 */
export function geometricProbabilities(aspect, heightRatio) {
  if (![aspect, heightRatio].every(r => Number.isFinite(r) && r > 0)) {
    throw new RangeError('Prism ratios must be positive finite numbers.');
  }
  const { verts, normals } = makeTriPrism(aspect, 1, heightRatio);
  const p = solidAngleFractions(verts, normals);
  return BINOMIAL_ORDER.map(i => p[i]);
}

/** Symmetry and normalization leave two constraints: an end (A) and the base (C). */
export function solveBinomialGeometry() {
  // For the rectangular base, with x = L/w and z = 2h/(3w), we have
  // tan(π P(C)) = x / (z sqrt(1 + x² + z²)). Solve for z² at fixed P(C)
  // and bisect in x, since P(A) decreases along this contour.
  const cot = 1 / Math.tan(Math.PI * BINOMIAL_TARGET[2]);
  let lo = 0.25, hi = 2.5;
  for (let i = 0; i < 55; i++) {
    const aspect = (lo + hi) / 2;
    const a = 1 + aspect * aspect, b = aspect * cot;
    const height = 1.5 * Math.sqrt(2 * b * b / (a + Math.hypot(a, 2 * b)));
    if (height < 0.2) { lo = aspect; continue; }
    if (height > 1.5) { hi = aspect; continue; }
    const p = geometricProbabilities(aspect, height);
    if (p.every((v, j) => Math.abs(v - BINOMIAL_TARGET[j]) < 1e-15)) return { aspect, height };
    if (p[0] > BINOMIAL_TARGET[0]) lo = aspect;
    else hi = aspect;
  }
  throw new Error('No geometric solution found within the prism ratio limits.');
}

export const GEOMETRIC_SOLUTION = Object.freeze(solveBinomialGeometry());

// --------------------------------------------------------------------------
// Model construction (same MJCF as build_xml in dice_sim.py)
// --------------------------------------------------------------------------

const g9 = (x) => Number(x.toPrecision(9)).toString();

export function buildXml(aspect, nDice, p) {
  const { verts } = shapeGeometry(aspect, p);
  const vstr = verts.flat().map(g9).join(' ');
  const sr = `${p.timeconst} ${p.dampratio}`;
  const fr = `${p.mu_slide} ${p.mu_torsion} ${p.mu_roll}`;
  let bodies = '';
  for (let i = 0; i < nDice; i++) {
    bodies +=
      `<body name="d${i}" pos="${(i % 50) * 0.5} ${Math.floor(i / 50) * 0.5} 0.2">` +
      `<freejoint/><geom type="mesh" mesh="prism" density="${p.density}" ` +
      `contype="1" conaffinity="2" condim="6" friction="${fr}" ` +
      `solref="${sr}" priority="1"/></body>`;
  }
  return `<mujoco>
  <option timestep="${p.timestep}" integrator="implicitfast" gravity="0 0 -9.81"/>
  <asset><mesh name="prism" vertex="${vstr}"/></asset>
  <worldbody>
    <geom type="plane" size="0 0 1" contype="2" conaffinity="1"
          condim="6" friction="${fr}" solref="${sr}"/>
    ${bodies}
  </worldbody>
</mujoco>`;
}

function quatToMat(q) {
  const [w, x, y, z] = q;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
  ];
}

function randomUnit(rng, k) {
  let v, n;
  do { v = Array.from({ length: k }, rng.normal); n = Math.hypot(...v); } while (n === 0);
  return v.map((x) => x / n);
}

/** Random throws, in the same distribution as roll_batch in dice_sim.py. */
function makeThrows(rng, n, verts, p) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const q = randomUnit(rng, 4);
    const R = quatToMat(q);
    let lowest = Infinity;
    for (const v of verts) lowest = Math.min(lowest, R[6] * v[0] + R[7] * v[1] + R[8] * v[2]);
    const h = rng.uniform(p.drop_h);
    const vdir = rng.uniform([0, 2 * Math.PI]);
    const vh = rng.uniform(p.v_horiz);
    const vz = -rng.uniform(p.v_down);
    const wdir = randomUnit(rng, 3);
    const wmag = rng.uniform(p.omega);
    const w = wdir.map((x) => x * wmag);
    // free-joint angular velocity is expressed in the body frame: R^T w
    const wb = [
      R[0] * w[0] + R[3] * w[1] + R[6] * w[2],
      R[1] * w[0] + R[4] * w[1] + R[7] * w[2],
      R[2] * w[0] + R[5] * w[1] + R[8] * w[2],
    ];
    out.push({ q, z: h - lowest, v: [vh * Math.cos(vdir), vh * Math.sin(vdir), vz], wb, wmag, vh, h });
  }
  return out;
}

function classify(mat9, normals, cockedDeg) {
  let best = 0, bestZ = Infinity;
  for (let j = 0; j < normals.length; j++) {
    const n = normals[j];
    const z = mat9[6] * n[0] + mat9[7] * n[1] + mat9[8] * n[2];
    if (z < bestZ) { bestZ = z; best = j; }
  }
  const align = -bestZ;
  return { face: best, align, cocked: align < Math.cos((cockedDeg * Math.PI) / 180) };
}

/**
 * Simulate n independent rolls in one MuJoCo model.
 * Returns { face:Int8Array, settled:Uint8Array, cocked:Uint8Array, t_rest:Float64Array }.
 * onProgress(fractionOfTmax) is called every snapshot if given.
 */
export function rollBatch(mj, aspect, n, seed, p, onProgress) {
  const rng = makeRng(seed);
  const model = mj.MjModel.from_xml_string(buildXml(aspect, n, p));
  const data = new mj.MjData(model);
  try {
    const { verts, normals } = shapeGeometry(aspect, p);
    const throws = makeThrows(rng, n, verts, p);
    {
      const qpos = data.qpos, qvel = data.qvel;
      for (let i = 0; i < n; i++) {
        const t = throws[i];
        qpos.set([(i % 50) * 0.5, Math.floor(i / 50) * 0.5, t.z, ...t.q], 7 * i);
        qvel.set([...t.v, ...t.wb], 6 * i);
      }
    }
    mj.mj_forward(model, data);

    const snap = 0.05;
    const stepsPerSnap = Math.round(snap / p.timestep);
    const hold = new Float64Array(n);
    const done = new Uint8Array(n);
    const tRest = new Float64Array(n).fill(NaN);
    let prevPos = data.xpos.slice(3);
    let prevMat = data.xmat.slice(9);
    let nDone = 0;
    const nSnaps = Math.floor(p.t_max / snap + 1e-9);
    const dangCos = Math.cos((p.rest_dang * Math.PI) / 180);
    for (let k = 0; k < nSnaps; k++) {
      for (let s = 0; s < stepsPerSnap; s++) mj.mj_step(model, data);
      const pos = data.xpos.slice(3);
      const mat = data.xmat.slice(9);
      for (let i = 0; i < n; i++) {
        const dx = pos[3 * i] - prevPos[3 * i];
        const dy = pos[3 * i + 1] - prevPos[3 * i + 1];
        const dz = pos[3 * i + 2] - prevPos[3 * i + 2];
        const dpos = Math.sqrt(dx * dx + dy * dy + dz * dz);
        let tr = 0;
        for (let e = 0; e < 9; e++) tr += mat[9 * i + e] * prevMat[9 * i + e];
        const c = Math.max(-1, Math.min(1, (tr - 1) / 2));
        // dang < rest_dang  <=>  cos(dang) > cos(rest_dang)
        const calm = dpos < p.rest_dpos && c > dangCos;
        hold[i] = calm ? hold[i] + snap : 0;
        if (!done[i] && hold[i] >= p.rest_hold) { done[i] = 1; tRest[i] = data.time; nDone++; }
      }
      prevPos = pos;
      prevMat = mat;
      if (onProgress) onProgress((k + 1) / nSnaps, nDone / n);
      if (nDone === n) break;
    }
    const mat = data.xmat;
    const face = new Int8Array(n), cocked = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const r = classify(mat.subarray(9 * (i + 1), 9 * (i + 2)), normals, p.cocked_deg);
      face[i] = r.face;
      cocked[i] = r.cocked ? 1 : 0;
    }
    return { face, settled: done, cocked, t_rest: tRest };
  } finally {
    data.delete();
    model.delete();
  }
}

/**
 * Simulate one roll and record the pose every `frameDt` seconds, for replay.
 * Returns { frames: [{t, pos:[3], mat:[9]}], face, cocked, settled, verts, normals }.
 */
export function recordRoll(mj, aspect, seed, p, frameDt = 1 / 60) {
  const rng = makeRng(seed);
  const model = mj.MjModel.from_xml_string(buildXml(aspect, 1, p));
  const data = new mj.MjData(model);
  try {
    const { verts, normals } = shapeGeometry(aspect, p);
    const t = makeThrows(rng, 1, verts, p)[0];
    data.qpos.set([0, 0, t.z, ...t.q], 0);
    data.qvel.set([...t.v, ...t.wb], 0);
    mj.mj_forward(model, data);
    const frames = [];
    const push = () => frames.push({ t: data.time, pos: Array.from(data.xpos.slice(3, 6)), mat: Array.from(data.xmat.slice(9, 18)) });
    push();
    const snap = 0.05, stepsPerSnap = Math.round(snap / p.timestep);
    const stepsPerFrame = Math.max(1, Math.round(frameDt / p.timestep));
    let hold = 0, settled = false, prevPos = data.xpos.slice(3, 6), prevMat = data.xmat.slice(9, 18);
    const dangCos = Math.cos((p.rest_dang * Math.PI) / 180);
    const total = Math.round(p.t_max / p.timestep);
    let tail = -1;
    for (let s = 1; s <= total; s++) {
      mj.mj_step(model, data);
      if (s % stepsPerFrame === 0) push();
      if (s % stepsPerSnap === 0) {
        const pos = data.xpos.slice(3, 6), mat = data.xmat.slice(9, 18);
        const dpos = Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1], pos[2] - prevPos[2]);
        let tr = 0;
        for (let e = 0; e < 9; e++) tr += mat[e] * prevMat[e];
        const calm = dpos < p.rest_dpos && (tr - 1) / 2 > dangCos;
        hold = calm ? hold + snap : 0;
        prevPos = pos; prevMat = mat;
        if (!settled && hold >= p.rest_hold) { settled = true; tail = s + Math.round(0.3 / p.timestep); }
      }
      if (tail > 0 && s >= tail) break;
    }
    const r = classify(data.xmat.slice(9, 18), normals, p.cocked_deg);
    return { frames, face: r.face, cocked: r.cocked, settled, verts, normals };
  } finally {
    data.delete();
    model.delete();
  }
}

// --------------------------------------------------------------------------
// Statistics (same as summarize / wilson / fit_crossing in dice_sim.py)
// --------------------------------------------------------------------------

export function wilson(k, n, z = 1.96) {
  if (n === 0) return [NaN, NaN, NaN];
  const ph = k / n;
  const den = 1 + (z * z) / n;
  const c = (ph + (z * z) / (2 * n)) / den;
  const hw = (z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n))) / den;
  return [ph, c - hw, c + hw];
}

function erfc(x) {
  // Numerical Recipes erfc, |error| < 1.2e-7
  const z = Math.abs(x), t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 +
    t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

/** Chi-square goodness-of-fit to equal counts; df = k-1 (k = 2 or 3). */
export function chisquareEqual(counts) {
  const tot = counts.reduce((a, b) => a + b, 0);
  if (!tot) return NaN;
  const e = tot / counts.length;
  const x = counts.reduce((s, c) => s + ((c - e) * (c - e)) / e, 0);
  const df = counts.length - 1;
  if (df === 1) return erfc(Math.sqrt(x / 2));
  if (df === 2) return Math.exp(-x / 2);
  return NaN;
}

/** Merge per-batch results into a summary row like the Python CSV. */
export function summarize(aspect, counts, rolls, unsettled, cockedN, p) {
  const valid = counts.reduce((a, b) => a + b, 0);
  const kEnd = counts[0] + counts[1];
  const [pe, lo, hi] = wilson(kEnd, valid);
  const g = shapeGeometry(aspect, p);
  const sa = solidAngleFractions(g.verts, g.normals);
  const faces = counts.map((c) => {
    const [ph, flo, fhi] = wilson(c, valid);
    return { n: c, p: ph, lo: flo, hi: fhi };
  });
  return {
    aspect, rolls, valid, unsettled, cocked: cockedN,
    p_end: pe, p_end_lo: lo, p_end_hi: hi,
    p_end_face: pe / 2, p_side_face: (1 - pe) / 3,
    counts: counts.slice(), faces,
    chi2_p_ends: chisquareEqual(counts.slice(0, 2)),
    chi2_p_sides: chisquareEqual(counts.slice(2)),
    p_end_solid_angle: sa[0] + sa[1],
    solid_angles: sa,
    chi2_p_slopes: chisquareEqual([counts[2], counts[4]]),
  };
}

/** Pearson discrepancy per observation, and the fixed-target test (4 df).
 *  Calibration candidates must be validated on fresh rolls. */
export function binomialFit(row) {
  if (!row.valid) return { loss: NaN, chi2: NaN, p: NaN, maxError: NaN };
  const probs = BINOMIAL_ORDER.map(i => row.counts[i] / row.valid);
  const loss = probs.reduce((sum, prob, i) => sum + (prob - BINOMIAL_TARGET[i]) ** 2 / BINOMIAL_TARGET[i], 0);
  const chi2 = row.valid * loss;
  return { loss, chi2, p: Math.exp(-chi2/2) * (1 + chi2/2), maxError: Math.max(...probs.map((v,i) => Math.abs(v - BINOMIAL_TARGET[i]))) };
}

/** Binomial GLM logit(P_end) = b0 + b1 log a + b2 (log a)^2, fit by IRLS. */
function fitLogitQuad(x, k, n) {
  let b = [0, 0, 0];
  for (let it = 0; it < 50; it++) {
    const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], g = [0, 0, 0];
    for (let i = 0; i < x.length; i++) {
      const X = [1, x[i], x[i] * x[i]];
      const eta = b[0] + b[1] * X[1] + b[2] * X[2];
      const mu = 1 / (1 + Math.exp(-eta));
      const w = n[i] * mu * (1 - mu);
      for (let r = 0; r < 3; r++) {
        g[r] += X[r] * (k[i] - n[i] * mu);
        for (let c = 0; c < 3; c++) H[r][c] += w * X[r] * X[c];
      }
    }
    const step = solve3(H, g);
    if (!step) break;
    b = b.map((v, i) => v + step[i]);
    if (Math.max(...step.map(Math.abs)) < 1e-10) break;
  }
  return b;
}

function solve3(A, y) {
  const M = A.map((row, i) => [...row, y[i]]);
  for (let c = 0; c < 3; c++) {
    let piv = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-300) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[3] / M[i][i]);
}

function invertCurve(b, t, xmin, xmax) {
  const N = 4001;
  let prevG = xmin, prevP = 1 / (1 + Math.exp(-(b[0] + b[1] * xmin + b[2] * xmin * xmin)));
  for (let i = 1; i < N; i++) {
    const gx = xmin + ((xmax - xmin) * i) / (N - 1);
    const pr = 1 / (1 + Math.exp(-(b[0] + b[1] * gx + b[2] * gx * gx)));
    if (Math.sign(pr - t) !== Math.sign(prevP - t)) {
      return Math.exp(prevG + ((t - prevP) * (gx - prevG)) / (pr - prevP));
    }
    prevG = gx; prevP = pr;
  }
  return NaN;
}

function binomial(rng, n, p) {
  if (n < 50) { let k = 0; for (let i = 0; i < n; i++) if (rng.random() < p) k++; return k; }
  // normal approximation with continuity correction is plenty for a CI
  const k = Math.round(n * p + Math.sqrt(n * p * (1 - p)) * rng.normal());
  return Math.max(0, Math.min(n, k));
}

/** Fair-d5 (0.4) and coin (0.5) aspect ratios with bootstrap CIs. */
export function fitCrossing(rows, { targets = [0.4, 0.5], window = [0.15, 0.75], nBoot = 500, seed = 7 } = {}) {
  const pts = rows.filter((r) => r.valid > 0 && r.p_end > window[0] && r.p_end < window[1]);
  if (pts.length < 3) return null;
  const x = pts.map((r) => Math.log(r.aspect));
  const n = pts.map((r) => r.valid);
  const k = pts.map((r) => Math.round(r.p_end * r.valid));
  const xmin = Math.min(...x), xmax = Math.max(...x);
  const b = fitLogitQuad(x, k, n);
  const rng = makeRng(seed);
  const pfit = x.map((xi) => 1 / (1 + Math.exp(-(b[0] + b[1] * xi + b[2] * xi * xi))));
  const boots = targets.map(() => []);
  for (let it = 0; it < nBoot; it++) {
    const kb = n.map((ni, i) => binomial(rng, ni, pfit[i]));
    const bb = fitLogitQuad(x, kb, n);
    targets.forEach((t, j) => { const v = invertCurve(bb, t, xmin, xmax); if (Number.isFinite(v)) boots[j].push(v); });
  }
  const pct = (arr, q) => { const s = arr.slice().sort((a, c) => a - c); if (!s.length) return NaN; const i = (s.length - 1) * q; const lo = Math.floor(i); return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo); };
  const out = {};
  targets.forEach((t, j) => { out[t] = { aspect: invertCurve(b, t, xmin, xmax), lo: pct(boots[j], 0.025), hi: pct(boots[j], 0.975) }; });
  return { crossings: out, beta: b };
}

export function geomspace(a, b, n) {
  if (n === 1) return [a];
  return Array.from({ length: n }, (_, i) => Number((a * Math.pow(b / a, i / (n - 1))).toFixed(4)));
}
