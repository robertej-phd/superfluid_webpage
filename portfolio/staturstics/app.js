import {
  DEFAULT_PARAMS, SENS_VARIANTS, FACE_LABELS, shapeGeometry, solidAngleEnd,
  summarize, fitCrossing, geomspace, GEOMETRIC_SOLUTION,
  binomialFit,
  PRISM_FACES, exportPrismSTL, prismSTLFilename,
} from './sim-core.js?v=theory-1';
import { createComparison, download } from './comparison.js?v=fit-1';
import { FIT_LEVELS, fitBudget, optimizeDie } from './optimizer.js?v=fit-1';
import { BASIN_COLORS, drawBasins } from './basins.js?v=theory-1';

// ==========================================================================
// Small helpers
// ==========================================================================

const $ = (id) => document.getElementById(id);
const fmt = (x, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : '–');
const clone = (o) => JSON.parse(JSON.stringify(o));
const SVGNS = 'http://www.w3.org/2000/svg';
const COLORS = { end: '#2a6fdb', side: '#e0782b', fair: '#2e9d4f', you: '#111' };

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') e.textContent = v; else e.setAttribute(k, v);
  }
  if (parent) parent.appendChild(e);
  return e;
}

function randomSeed() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] >>> 1;
}

function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  const split = (line) => {
    const out = []; let cur = '', q = false;
    for (const ch of line) {
      if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const head = split(lines[0]);
  return lines.slice(1).map((l) => {
    const v = split(l); const r = {};
    head.forEach((h, i) => { const n = Number(v[i]); r[h] = v[i] !== '' && Number.isFinite(n) ? n : v[i]; });
    return r;
  });
}

// ==========================================================================
// State
// ==========================================================================

const state = {
  params: clone(DEFAULT_PARAMS),
  variant: 'baseline',
  mode: 'binomial',
  aspect: GEOMETRIC_SOLUTION.aspect,
  height: GEOMETRIC_SOLUTION.height,
  fairAspect: 0.624,
  binomialAspect: GEOMETRIC_SOLUTION.aspect,
  grid: null,
  fitting: false,
  study: null,          // rows of sweep_results.csv
  studyCross: null,     // crossings.json
  studySens: null,      // rows of sensitivity csv
  browserPoints: [],    // {aspect, row, baseline}
  browserSens: {},      // key -> row
  sweepFit: null,
  busy: false,
};

// ==========================================================================
// Worker pool
// ==========================================================================

const BATCH = 50;
const nWorkers = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1));
const workers = [];
let queue = [];
let jobToken = 0;
let readyCount = 0;
const pending = new Map();
const cancellations = new Set();
let msgId = 0;

function startPool() {
  for (let i = 0; i < nWorkers; i++) {
    const w = new Worker(new URL('./worker.js?v=theory-1', import.meta.url), { type: 'module' });
    w.busy = false;
    w.onmessage = (ev) => onWorkerMessage(w, ev.data);
    w.onerror = e => {
      if (w.ready) readyCount--;
      w.ready = false;
      const message = e.message || 'Physics worker failed.';
      if (!readyCount && state.busy) {
        if (state.fitting) $('fit-status').textContent = 'Fit interrupted. Reload to restart the physics engine.';
        cancelAll();
        setFitting(false);
        setBusy(false);
        setProgress(0);
      }
      onWorkerMessage(w, { type:'error', id:w.currentId, message });
    };
    workers.push(w);
  }
}

function onWorkerMessage(w, msg) {
  if (msg.type === 'ready') {
    w.ready = true;
    readyCount++;
    if (readyCount === 1) onEngineReady();
    pump();
    return;
  }
  if (msg.type === 'error') {
    setStatus(`Simulation error: ${msg.message}`);
  }
  const cb = pending.get(msg.id);
  pending.delete(msg.id);
  w.busy = false;
  if (cb) cb(msg);
  pump();
}

function pump() {
  for (const w of workers) {
    if (!w.ready || w.busy || !queue.length) continue;
    const task = queue.shift();
    const id = ++msgId;
    pending.set(id, task.cb);
    w.currentId = id;
    w.busy = true;
    w.postMessage({ ...task.msg, id });
  }
}

/** Run `rolls` rolls at `aspect`, calling onUpdate(summary, done) as batches land. */
function runRolls(aspect, rolls, params, onUpdate, base = randomSeed()) {
  const token = jobToken;
  return new Promise((resolve) => {
    const cancel = () => resolve(null);
    cancellations.add(cancel);
    const counts = [0, 0, 0, 0, 0];
    let doneRolls = 0, unsettled = 0, cocked = 0, nBatches = 0, landed = 0;
    for (let left = rolls; left > 0; left -= BATCH) {
      const n = Math.min(BATCH, left);
      const seed = (base + nBatches++) >>> 0;
      queue.push({
        msg: { type: 'batch', aspect, n, seed, params },
        cb: (msg) => {
          if (token !== jobToken) return;
          landed++;
          if (msg.type === 'result') {
            for (let j = 0; j < 5; j++) counts[j] += msg.counts[j];
            unsettled += msg.unsettled; cocked += msg.cocked; doneRolls += msg.n;
          }
          const row = summarize(aspect, counts, doneRolls, unsettled, cocked, params);
          const finished = landed === nBatches;
          onUpdate(row, doneRolls / rolls, finished);
          if (finished) { cancellations.delete(cancel); resolve(row); }
        },
      });
    }
    pump();
  });
}

function cancelAll() {
  jobToken++;
  // Resolve cancelled batch promises; stale worker replies are ignored by token.
  for (const cancel of cancellations) cancel();
  cancellations.clear();
  const records = queue.filter(task => task.msg.type === 'record');
  queue = records;
}

function recordOne(aspect, params) {
  return new Promise((resolve) => {
    queue.unshift({ msg: { type: 'record', aspect, seed: randomSeed(), params }, cb: resolve });
    pump();
  });
}

// ==========================================================================
// Parameters and controls
// ==========================================================================

const FIELDS = [
  ['side_mm', 1], ['density', 1], ['mu_slide', 1], ['dampratio', 1],
  ['drop_h', 100], ['v_horiz', 1], ['v_down', 1], ['omega', 1],
];

function paramsForVariant(key) {
  const v = SENS_VARIANTS.find((x) => x.key === key);
  return { ...clone(DEFAULT_PARAMS), ...clone(v ? v.kw : {}) };
}

function writeFields() {
  for (const [k, scale] of FIELDS) {
    const v = state.params[k];
    if (Array.isArray(v)) {
      $(`p-${k}-0`).value = +(v[0] * scale).toFixed(4);
      $(`p-${k}-1`).value = +(v[1] * scale).toFixed(4);
    } else {
      $(`p-${k}`).value = +(v * scale).toFixed(4);
    }
  }
}

function readFields() {
  const p = clone(state.params);
  for (const [k, scale] of FIELDS) {
    if (Array.isArray(p[k])) {
      let a = Number($(`p-${k}-0`).value) / scale, b = Number($(`p-${k}-1`).value) / scale;
      if (!(a >= 0)) a = 0; if (!(b >= 0)) b = 0;
      p[k] = [Math.min(a, b), Math.max(a, b)];
    } else {
      const x = Number($(`p-${k}`).value) / scale;
      if (Number.isFinite(x) && (x > 0 || (k === 'mu_slide' && x === 0))) {
        p[k] = k === 'side_mm' ? +x.toFixed(3) : x;
      }
    }
  }
  return p;
}

function isBaseline(p) {
  return JSON.stringify(p) === JSON.stringify(DEFAULT_PARAMS);
}

function variantLabel() {
  if (state.variant === 'custom') return 'custom settings';
  return SENS_VARIANTS.find((x) => x.key === state.variant).name;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const ratio = (v, lo, hi) => +clamp(v, lo, hi).toFixed(6);
const isBinomial = () => state.mode === 'binomial';
const BINOMIAL_FACE_NAMES = ['A', 'E', 'B', 'C', 'D'];
function geometryParams() {
  return isBinomial() ? { ...state.params, height_ratio: state.height } : clone(state.params);
}

function setAspect(value) {
  if (!Number.isFinite(value)) return;
  state.aspect = clamp(value, 0.25, 2.5);
  if (isBinomial()) state.binomialAspect = state.aspect; else state.fairAspect = state.aspect;
  refreshGeometry();
}

function setHeight(value) {
  if (!Number.isFinite(value)) return;
  state.height = clamp(value, 0.2, 1.5);
  refreshGeometry();
}

function downloadSTL() {
  try {
    const params = geometryParams();
    const data = exportPrismSTL(state.aspect, params);
    download(data, 'model/stl', prismSTLFilename(state.aspect, params));
    $('export-status').textContent = 'STL generated at the displayed dimensions.';
  } catch (error) {
    $('export-status').textContent = 'STL could not be generated: ' + error.message;
  }
}

function applyGeometry({ aspect, height, width = state.params.side_mm }) {
  state.params.side_mm = width;
  state.height = height;
  writeFields();
  setAspect(aspect);
}

function resetGeometry() {
  if (isBinomial()) applyGeometry(GEOMETRIC_SOLUTION);
  else setAspect(0.624);
}

function refreshGeometry() {
  $('fit-result').hidden = true;
  $('fit-status').textContent = '';
  $('export-status').textContent = '';
  $('watch-card').hidden = true;
  cancelAnimationFrame(replayRAF);
  if (!state.busy) {
    setProgress(0);
    if (readyCount) setStatus('Physics engine ready.');
  }
  $('aspect').value = state.aspect.toFixed(isBinomial() ? 6 : 3);
  $('aspect-range').value = state.aspect;
  $('height').value = state.height.toFixed(6);
  $('height-range').value = state.height;
  const s = state.params.side_mm;
  if (isBinomial()) {
    const apex = 2 * Math.atan(0.5 / state.height) * 180 / Math.PI;
    $('dims').textContent = 'Length ' + fmt(state.aspect*s,3) + ' mm · height ' +
      fmt(state.height*s,3) + ' mm · apex ' + fmt(apex,1) + '°';
    comparison.setGeometry(state.aspect,geometryParams());
  } else {
    $('headline').textContent = 'Press Roll to test this die.';
    $('compare').textContent = '';
    $('face-chart').innerHTML = '';
    $('dims').textContent = 'For a ' + fmt(s,1) + ' mm triangle that is a ' + fmt(state.aspect*s,1) +
      ' mm long prism. Solid-angle model: P(either end) = ' + fmt(solidAngleEnd(state.aspect)) + '.';
    drawSweepChart();
  }
  drawPreview();
}

function switchMode(mode) {
  state.mode = mode;
  const bin = isBinomial();
  state.aspect = bin ? state.binomialAspect : state.fairAspect;
  document.body.classList.toggle('designer', bin);
  for (const id of ['basin-figure','physical','pilot-geometry','theory-note','export-csv']) $(id).hidden = !bin;
  $('uncertainty').hidden = true;
  $('fit-panel').hidden = !bin;
  $('reset-geometry').textContent = bin ? 'Theory solution' : 'Reset geometry';
  $('results-title').textContent = bin ? 'Landing probabilities' : 'Results';
  $('model-hint').textContent = bin ? 'Drag to rotate. Each region’s share of the sphere gives that face’s probability.' :
    'Drag to rotate. The original study found a fair point at L/s = 0.624.';
  $('aspect').step = bin ? '0.000001' : '0.001';
  $('mode').value = mode;
  $('height-control').hidden = !bin;
  $('binomial-results').hidden = !bin;
  $('binomial-search').hidden = !bin;
  $('face-chart').toggleAttribute('hidden', bin);
  $('fair-sweep').hidden = bin;
  $('fair-sensitivity').hidden = bin;
  $('aspect-range').setAttribute('aria-label', bin ? 'Prism length divided by triangle base' : 'Prism length divided by triangle side');
  $('length-label').textContent = bin ? 'Length / width (L/w)' : 'Length / side (L/s)';
  $('headline').textContent = 'Press Roll to start. Results update live as dice settle.';
  $('compare').textContent = '';
  $('face-chart').innerHTML = '';
  $('watch-card').hidden = true;
  refreshGeometry();
  setProgress(0);
  setBusy(false);
  if (readyCount) setStatus('Physics engine ready.');
  if (bin) renderGrid();
}

function initControls() {
  const sel = $('variant');
  for (const v of SENS_VARIANTS) sel.add(new Option(v.name, v.key));
  sel.add(new Option('custom settings', 'custom'));
  sel.value = 'baseline';
  sel.addEventListener('change', () => {
    state.variant = sel.value;
    if (sel.value !== 'custom') {
      state.params = { ...paramsForVariant(sel.value), side_mm: state.params.side_mm };
    }
    writeFields();
    setAspect(state.aspect);
  });
  writeFields();
  document.querySelectorAll('[id^="p-"]').forEach((inp) => inp.addEventListener('change', () => {
    if (inp.value === '' || inp.validity.rangeOverflow || inp.validity.rangeUnderflow || inp.validity.badInput) {
      writeFields();
      return;
    }
    state.params = readFields();
    writeFields();
    const match = SENS_VARIANTS.find((v) => JSON.stringify({ ...paramsForVariant(v.key), side_mm: state.params.side_mm }) === JSON.stringify(state.params));
    state.variant = match ? match.key : 'custom';
    sel.value = state.variant;
    setAspect(state.aspect);
  }));
  $('mode').addEventListener('change', e => switchMode(e.target.value));
  $('aspect-range').addEventListener('input', e => setAspect(Number(e.target.value)));
  $('aspect').addEventListener('change', e => {
    const x = e.target.value ? +Number(e.target.value).toFixed(isBinomial() ? 6 : 3) : state.aspect;
    setAspect(isBinomial() && x === +GEOMETRIC_SOLUTION.aspect.toFixed(6) ? GEOMETRIC_SOLUTION.aspect : x);
  });
  $('height-range').addEventListener('input', e => setHeight(Number(e.target.value)));
  $('height').addEventListener('change', e => {
    const h = e.target.value ? +Number(e.target.value).toFixed(6) : state.height;
    setHeight(h === +GEOMETRIC_SOLUTION.height.toFixed(6) ? GEOMETRIC_SOLUTION.height : h);
  });
  $('reset-geometry').addEventListener('click', resetGeometry);
  $('pilot-geometry').addEventListener('click', () => applyGeometry({aspect:0.730, height:0.460}));
  initPreview();
  $('download-stl').addEventListener('click', downloadSTL);
  $('fit-run').addEventListener('click', runFit);
  $('fit-stop').addEventListener('click', stopRun);
  $('fit-level').addEventListener('change', showFitBudget);
  showFitBudget();
  $('grid-run').addEventListener('click', runGrid);
  $('run').addEventListener('click', runSingle);
  $('stop').addEventListener('click', stopRun);
  $('watch').addEventListener('click', watchRoll);
  $('sweep-run').addEventListener('click', runSweep);
  $('sens-run').addEventListener('click', runSensitivity);
  switchMode(state.mode);
}

function onEngineReady() {
  $('run').textContent = 'Roll';
  setBusy(false);
  setStatus(`Physics engine ready, using ${nWorkers} ${nWorkers === 1 ? 'thread' : 'threads'}.`);
}

function setBusy(b) {
  state.busy = b;
  $('run').disabled = b || readyCount === 0;
  $('sweep-run').disabled = b || readyCount === 0;
  $('sens-run').disabled = b || readyCount === 0;
  $('watch').disabled = b || readyCount === 0;
  $('fit-run').disabled = b || readyCount === 0;
  $('fit-level').disabled = b;
  $('grid-run').disabled = b || readyCount === 0;
  $('stop').disabled = !b;
  for (const id of ['mode','aspect','aspect-range','height','height-range','variant','reset-geometry','pilot-geometry','saved-shapes','rolls','grid-rolls','sw-min','sw-max','sw-n','sw-rolls','sens-rolls']) $(id).disabled = b;
  document.querySelectorAll('[id^="p-"]').forEach(el => { el.disabled = b; });
  document.querySelectorAll('#grid-results button').forEach(el => { el.disabled = b; });
}

function setStatus(t) { $('status').textContent = t; }
function setProgress(f) { $('bar').style.width = `${Math.round(f * 100)}%`; }

function stopRun() {
  cancelAll();
  if (state.fitting) {
    setFitting(false);
    setBusy(false);
    setProgress(0);
    const message = 'Fit stopped. Your selected shape and saved rolls are unchanged.';
    $('fit-status').textContent = message;
    setStatus(message);
    return;
  }
  if (isBinomial()) comparison.finishRun();
  setBusy(false);
  setProgress(0);
  setStatus('Stopped. Results so far are kept above.');
}

// ==========================================================================
// Study reference values
// ==========================================================================

/** Study's P(either end) at aspect a, interpolated in log(a). */
function studyPEnd(a) {
  const rows = state.study;
  if (!rows) return NaN;
  const x = Math.log(a);
  for (let i = 0; i < rows.length - 1; i++) {
    const x0 = Math.log(rows[i].aspect), x1 = Math.log(rows[i + 1].aspect);
    if (x >= x0 && x <= x1) {
      const t = (x - x0) / (x1 - x0);
      return rows[i].p_end + t * (rows[i + 1].p_end - rows[i].p_end);
    }
  }
  return NaN;
}

async function loadStudy() {
  try {
    const [sw, cr, se] = await Promise.all([
      fetch('data/sweep_results.csv').then((r) => r.text()),
      fetch('data/crossings.json').then((r) => r.json()),
      fetch('data/sensitivity_aspect0.62.csv').then((r) => r.text()),
    ]);
    state.study = parseCsv(sw);
    state.studyCross = cr;
    state.studySens = parseCsv(se);
  } catch (e) {
    console.warn('Could not load study data', e);
  }
  drawSweepChart();
  drawSensChart();
}

// ==========================================================================
// Single run
// ==========================================================================

async function runSingle() {
  cancelAll();
  setBusy(true);
  const aspect = state.aspect, rolls = Number($('rolls').value), params = geometryParams();
  const label = variantLabel(), token = jobToken, bin = isBinomial();
  setProgress(0);
  const t0 = performance.now();
  setStatus(`Rolling ${rolls.toLocaleString()} dice at ${bin ? 'L/w = ' + fmt(aspect,6) + ', h/w = ' + fmt(params.height_ratio,6) : 'L/s = ' + fmt(aspect)} (${label})…`);
  const row = await runRolls(aspect, rolls, params, (r, frac, finished) => {
    setProgress(frac);
    showResult(r, params, label);
    const rate = r.rolls / ((performance.now() - t0) / 1000);
    if (!finished) setStatus(`${r.rolls.toLocaleString()} of ${rolls.toLocaleString()} rolls · ${rate.toFixed(0)} rolls/s`);
  });
  if (!row || token !== jobToken) return;
  if (bin) comparison.finishRun();
  const secs = (performance.now() - t0) / 1000;
  setStatus(`Done: ${row.rolls.toLocaleString()} rolls in ${secs.toFixed(0)} s (${(row.rolls / secs).toFixed(0)} rolls/s).` + (row.rolls < rolls ? ' Some batches failed.' : ''));
  if (!bin) {
    state.browserPoints.push({ aspect, row, baseline: isBaseline(params), label });
    drawSweepChart();
  }
  setBusy(false);
}

function showResult(r, params, label) {
  if (params.height_ratio != null) { comparison.previewRun(r, params, label); return; }
  const fairIn = r.p_end_lo <= 0.4 && r.p_end_hi >= 0.4;
  let verdict;
  if (r.valid < 200) verdict = '<span class="verdict muted">Too few rolls to judge yet</span>';
  else if (fairIn) verdict = '<span class="verdict good">Fair d5 within the noise</span>';
  else if (r.p_end > 0.4) verdict = '<span class="verdict bad">Ends come up too often: make it longer</span>';
  else verdict = '<span class="verdict bad">Sides come up too often: make it shorter</span>';
  $('headline').innerHTML =
    `<div><div class="big">${fmt(r.p_end)} <small>P(either end)</small></div>` +
    `<div class="hint">95% CI ${fmt(r.p_end_lo)} to ${fmt(r.p_end_hi)} · fair d5 needs 0.400</div></div>` +
    `<div><div>Each end <b>${fmt(r.p_end_face)}</b> · each side <b>${fmt(r.p_side_face)}</b></div>${verdict}</div>`;
  const ref = studyPEnd(r.aspect);
  const bits = [];
  bits.push(`L/s = ${fmt(r.aspect)}, ${label}.`);
  if (isBaseline(params) && Number.isFinite(ref)) {
    const z = (r.p_end - ref) / Math.max(1e-9, (r.p_end_hi - r.p_end_lo) / 3.92);
    bits.push(`Study at this length: ${fmt(ref)} (interpolated), ${Math.abs(z) < 2 ? 'consistent with your run' : `${fmt(Math.abs(z), 1)} standard errors from your run`}.`);
  }
  bits.push(`Solid-angle model: ${fmt(r.p_end_solid_angle)}.`);
  bits.push(`Symmetry checks: ends p = ${fmt(r.chi2_p_ends, 2)}, sides p = ${fmt(r.chi2_p_sides, 2)}.`);
  if (r.unsettled || r.cocked) bits.push(`Left out: ${r.unsettled} never settled, ${r.cocked} came to rest cocked.`);
  $('compare').textContent = bits.join(' ');
  drawFaceChart(r, params);
}


// ==========================================================================
// Local 2-D search (in the browser, no server computation)
// ==========================================================================

// Fit both shape ratios, using the selected die width and throw conditions.
function showFitBudget() {
  const level = $('fit-level').value, n = FIT_LEVELS[level].check;
  $('fit-hint').textContent = 'Start from theory and tune both ratios for the settings below. ' +
    fitBudget(level).toLocaleString() + ' rolls total, including ' + n.toLocaleString() +
    ' fresh rolls per shape. The fitted die loads automatically.';
}

function showFitResult({ shape, initial, fitted }, level) {
  const pct = p => fmt(p*100,2) + '%';
  const row = (label, r) => '<tr><th scope="row">' + label + '</th><td>' + pct(r.p_end) +
    '</td><td>' + pct(r.faces[3].p) + '</td><td>' + fmt(100*binomialFit(r).maxError,2) + ' pp</td></tr>';
  const n = FIT_LEVELS[level].check;
  const unchanged = shape.aspect === GEOMETRIC_SOLUTION.aspect && shape.height === GEOMETRIC_SOLUTION.height;
  const note = unchanged ? 'The fit kept the starting shape.' :
    binomialFit(fitted).loss < binomialFit(initial).loss ? 'The fit reduced Pearson discrepancy.' :
      'Pearson discrepancy did not improve. Theory solution restores the starting shape.';
  $('fit-result').innerHTML = '<table class="prob-table" aria-label="Independent simulated checks">' +
    '<thead><tr><th>Fresh rolls</th><th>A + E</th><th>C</th><th>Max gap</th></tr></thead><tbody>' +
    '<tr><th scope="row">Target</th><td>12.50%</td><td>37.50%</td><td>—</td></tr>' +
    row('Start', initial) + row('Fitted', fitted) + '</tbody></table>' +
    '<p class="hint">' + note + ' Max gap is the largest face error. ' +
    (initial.valid === n && fitted.valid === n ? n.toLocaleString() + ' valid rolls per shape.' :
      'Valid rolls · start ' + initial.valid.toLocaleString() + ', fitted ' + fitted.valid.toLocaleString() +
      ' of ' + n.toLocaleString() + ' each.') +
    ' Download the STL and <a href="#physical">record physical rolls</a> to check the print.</p>';
  $('fit-result').hidden = false;
}

function setFitting(active) {
  state.fitting = active;
  $('fit-progress').hidden = !active;
  $('fit-stop').hidden = !active;
  $('physical').inert = active;
  $('download-stl').disabled = active;
}

async function runFit() {
  if (!isBinomial() || state.busy) return;
  if (!$('counts-form').hidden) {
    $('fit-status').textContent = 'Save or cancel your physical count edits before fitting another shape.';
    return;
  }
  cancelAll();
  const token = jobToken, level = $('fit-level').value, total = fitBudget(level);
  const params = clone(state.params), label = variantLabel();
  let stage, completed = 0;
  setFitting(true);
  setBusy(true);
  $('fit-result').hidden = true;
  function progress() {
    const f = completed / total;
    $('fit-progress').value = f;
    setProgress(f);
    const message = stage + ' · ' + completed.toLocaleString() + ' / ' + total.toLocaleString() + ' rolls';
    $('fit-status').textContent = message;
    setStatus(message);
  }
  try {
    const result = await optimizeDie({
      level, seed: randomSeed(),
      onStage(name, center) {
        stage = name + ' · L/w ' + fmt(center.aspect,4) + ' · h/w ' + fmt(center.height,4);
        progress();
      },
      simulate(shape, n, seed) {
        let last = 0;
        return runRolls(shape.aspect, n, { ...params, height_ratio:shape.height }, row => {
          completed += row.rolls - last;
          last = row.rolls;
          progress();
        }, seed);
      },
    });
    if (token !== jobToken || !result) return;
    // Only this independent check enters the selected shape's trial record.
    applyGeometry(result.shape);
    comparison.previewRun(result.fitted, geometryParams(), 'Fit validation · ' + label, {validation:true});
    comparison.finishRun();
    showFitResult(result, level);
    $('fit-status').textContent = 'Fitted die loaded · ' + params.side_mm + ' mm · ' + label;
    setStatus('Fit complete. The chart and STL use the fitted die. Simulation shows the fresh validation rolls.');
  } catch (error) {
    if (token !== jobToken) return;
    cancelAll();
    setFitting(false);
    setBusy(false);
    const message = 'Fit stopped. ' + error.message;
    $('fit-status').textContent = message;
    setStatus(message);
    setProgress(0);
  } finally {
    if (token === jobToken) { setFitting(false); setBusy(false); }
  }
}

function gridAround(v, lo, hi) {
  const d = Math.min((hi-lo)/3, Math.max(0.025, v*0.15));
  const center = clamp(v, lo+d, hi-d);
  return [ratio(center-d,lo,hi), center === v ? v : ratio(center,lo,hi), ratio(center+d,lo,hi)];
}

function renderGrid() {
  const out = $('grid-results'), grid = state.grid;
  if (!grid) { out.textContent = ''; return; }
  const complete = grid.cells.filter(c => c.row && c.row.valid && c.row.rolls === grid.rolls);
  const best = complete.reduce((b,c) => !b || binomialFit(c.row).loss < binomialFit(b.row).loss ? c : b, null);
  let html = '<p class="hint">Exploratory samples: ' + grid.rolls + ' rolls per shape · ' + grid.label + ' · base width ' +
    grid.params.side_mm + ' mm. Lower discrepancy is better. A highlighted candidate is not a validated optimum.</p>' +
    '<table class="search-table"><thead><tr><th scope="col">h/w ↓ · L/w →</th>';
  grid.lengths.forEach(v => { html += '<th scope="col">' + fmt(v) + '</th>'; });
  html += '</tr></thead><tbody>';
  grid.heights.forEach((h,j) => {
    html += '<tr><th scope="row">' + fmt(h) + '</th>';
    grid.lengths.forEach((l,i) => {
      const k = j*grid.lengths.length+i, cell = grid.cells[k], r = cell.row;
      if (r && r.valid && r.rolls === grid.rolls) {
        html += '<td><button class="candidate' + (cell === best ? ' best' : '') + '" data-cell="' + k + '"' +
          (state.busy ? ' disabled' : '') + ' title="Apply these geometry ratios">' + fmt(binomialFit(r).loss,4) +
          '<small>' + (cell === best ? 'Best sampled' : 'Select') + '</small></button></td>';
      } else html += '<td><span class="muted">' + (r ? r.rolls + '/' + grid.rolls : '—') + '</span></td>';
    });
    html += '</tr>';
  });
  out.innerHTML = html + '</tbody></table>';
  out.querySelectorAll('button[data-cell]').forEach(button => button.addEventListener('click', () => {
    const cell = grid.cells[Number(button.dataset.cell)];
    if (state.busy || !isBinomial()) return;
    applyGeometry({aspect:cell.l, height:cell.h, width:grid.params.side_mm});
    setStatus('Selected a sampled shape. Roll again to validate it using fresh throws and the current physics settings.');
  }));
}

async function runGrid() {
  if (!isBinomial() || state.busy) return;
  cancelAll();
  setBusy(true);
  const token = jobToken;
  const lengths = gridAround(state.aspect,0.25,2.5), heights = gridAround(state.height,0.2,1.5);
  const rolls = Number($('grid-rolls').value), params = clone(state.params), label = variantLabel();
  const cells = heights.flatMap(h => lengths.map(l => ({h,l,row:null})));
  state.grid = { lengths, heights, rolls, params, label, cells };
  const total = cells.length * rolls;
  setProgress(0);
  setStatus('Searching 9 shapes with ' + rolls + ' rolls each…');
  renderGrid();
  await Promise.all(cells.map(cell => runRolls(cell.l, rolls, { ...params, height_ratio:cell.h }, (row) => {
    cell.row = row;
    const done = cells.reduce((s,c) => s + (c.row?.rolls || 0),0);
    setProgress(done/total);
    setStatus('Search: ' + done.toLocaleString() + ' of ' + total.toLocaleString() + ' rolls');
    renderGrid();
  })));
  if (token !== jobToken) return;
  setBusy(false);
  renderGrid();
  const done = cells.reduce((s,c) => s + (c.row?.rolls || 0),0);
  setStatus('Search finished: ' + done.toLocaleString() + ' rolls. Select a measured cell, then validate with fresh rolls.' +
    (done < total ? ' Some batches failed.' : ''));
}

// ==========================================================================
// Charts
// ==========================================================================

function drawFaceChart(r, params) {
  const svg = $('face-chart');
  svg.innerHTML = '';
  const W = 640, H = 260, m = { l: 48, r: 16, t: 14, b: 34 };
  const ymax = Math.max(0.3, Math.min(1, Math.ceil((Math.max(...r.faces.map((f) => f.hi || 0)) + 0.03) * 20) / 20));
  const Y = (v) => m.t + (H - m.t - m.b) * (1 - v / ymax);
  const bw = (W - m.l - m.r) / 5;
  const g = el('g', { class: 'grid' }, svg);
  for (let v = 0; v <= ymax + 1e-9; v += ymax > 0.5 ? 0.1 : 0.05) {
    el('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }, g);
    el('text', { x: m.l - 6, y: Y(v) + 4, 'text-anchor': 'end', text: v.toFixed(2) }, svg);
  }
  el('line', { x1: m.l, x2: W - m.r, y1: Y(0.2), y2: Y(0.2), stroke: COLORS.fair, 'stroke-dasharray': '4 3' }, svg);
  const ref = isBaseline(params) ? studyPEnd(r.aspect) : NaN;
  const sa = r.p_end_solid_angle;
  r.faces.forEach((f, i) => {
    const isEnd = i < 2;
    const x = m.l + i * bw + bw * 0.2, w = bw * 0.6;
    const col = isEnd ? COLORS.end : COLORS.side;
    if (Number.isFinite(f.p)) {
      el('rect', { x, y: Y(f.p), width: w, height: Math.max(0, Y(0) - Y(f.p)), fill: col, 'fill-opacity': 0.75 }, svg)
        .appendChild(el('title', { text: `${FACE_LABELS[i]}: ${fmt(f.p)} (${fmt(f.lo)}–${fmt(f.hi)}), ${f.n} rolls` }));
      const cx = x + w / 2;
      el('line', { x1: cx, x2: cx, y1: Y(f.lo), y2: Y(f.hi), stroke: '#222' }, svg);
      el('line', { x1: cx - 6, x2: cx + 6, y1: Y(f.lo), y2: Y(f.lo), stroke: '#222' }, svg);
      el('line', { x1: cx - 6, x2: cx + 6, y1: Y(f.hi), y2: Y(f.hi), stroke: '#222' }, svg);
      el('text', { x: cx, y: Y(f.hi) - 5, 'text-anchor': 'middle', text: fmt(f.p) }, svg);
    }
    const saV = isEnd ? sa / 2 : (1 - sa) / 3;
    el('line', { x1: x - 4, x2: x + w + 4, y1: Y(saV), y2: Y(saV), stroke: '#888', 'stroke-dasharray': '2 2', 'stroke-width': 1.5 }, svg)
      .appendChild(el('title', { text: `solid-angle model: ${fmt(saV)}` }));
    if (Number.isFinite(ref)) {
      const rv = isEnd ? ref / 2 : (1 - ref) / 3;
      el('line', { x1: x - 4, x2: x + w + 4, y1: Y(rv), y2: Y(rv), stroke: '#000', 'stroke-width': 2 }, svg)
        .appendChild(el('title', { text: `study: ${fmt(rv)}` }));
    }
    el('text', { x: x + w / 2, y: H - m.b + 18, 'text-anchor': 'middle', text: FACE_LABELS[i] }, svg);
  });
  const lg = el('g', {}, svg);
  let lx = m.l + 4;
  const item = (draw, label) => { draw(lx); el('text', { x: lx + 26, y: m.t + 4, text: label }, lg); lx += 34 + label.length * 6.2; };
  if (Number.isFinite(ref)) item((x) => el('line', { x1: x, x2: x + 20, y1: m.t, y2: m.t, stroke: '#000', 'stroke-width': 2 }, lg), 'study');
  item((x) => el('line', { x1: x, x2: x + 20, y1: m.t, y2: m.t, stroke: '#888', 'stroke-dasharray': '2 2', 'stroke-width': 1.5 }, lg), 'solid-angle model');
  item((x) => el('line', { x1: x, x2: x + 20, y1: m.t, y2: m.t, stroke: COLORS.fair, 'stroke-dasharray': '4 3' }, lg), 'fair (0.20)');
}

function logAxis(lo, hi, x0, x1) {
  const L0 = Math.log(lo), L1 = Math.log(hi);
  return (a) => x0 + ((Math.log(a) - L0) / (L1 - L0)) * (x1 - x0);
}

function errorBar(svg, x, y, y0, y1, color, shape, filled, title) {
  el('line', { x1: x, x2: x, y1: y0, y2: y1, stroke: color, 'stroke-width': 1 }, svg);
  el('line', { x1: x - 2.5, x2: x + 2.5, y1: y0, y2: y0, stroke: color }, svg);
  el('line', { x1: x - 2.5, x2: x + 2.5, y1: y1, y2: y1, stroke: color }, svg);
  let mk;
  const st = { stroke: color, fill: filled ? color : '#fff', 'stroke-width': 1.3 };
  if (shape === 'circle') mk = el('circle', { cx: x, cy: y, r: 3.6, ...st }, svg);
  else if (shape === 'square') mk = el('rect', { x: x - 3.3, y: y - 3.3, width: 6.6, height: 6.6, ...st }, svg);
  else mk = el('path', { d: `M${x} ${y - 5.5}L${x + 5.5} ${y}L${x} ${y + 5.5}L${x - 5.5} ${y}Z`, ...st }, svg);
  if (title) mk.appendChild(el('title', { text: title }));
}

function drawSweepChart() {
  const svg = $('sweep-chart');
  if (!svg) return;
  svg.innerHTML = '';
  const W = 720, H = 420, m = { l: 52, r: 16, t: 16, b: 48 };
  const X = logAxis(0.23, 2.7, m.l, W - m.r);
  const ymax = 0.65;
  const Y = (v) => m.t + (H - m.t - m.b) * (1 - v / ymax);
  const g = el('g', { class: 'grid' }, svg);
  for (let v = 0; v <= ymax + 1e-9; v += 0.1) {
    el('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }, g);
    el('text', { x: m.l - 6, y: Y(v) + 4, 'text-anchor': 'end', text: v.toFixed(1) }, svg);
  }
  for (const t of [0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1, 1.5, 2, 2.5]) {
    el('line', { x1: X(t), x2: X(t), y1: m.t, y2: H - m.b }, g);
    el('text', { x: X(t), y: H - m.b + 16, 'text-anchor': 'middle', text: String(t) }, svg);
  }
  el('text', { x: (m.l + W - m.r) / 2, y: H - 8, 'text-anchor': 'middle', text: 'aspect ratio L / s (prism length ÷ triangle side)' }, svg);
  el('text', { x: 14, y: (m.t + H - m.b) / 2, 'text-anchor': 'middle', transform: `rotate(-90 14 ${(m.t + H - m.b) / 2})`, text: 'chance of landing on a given face' }, svg);

  // fair band from the study, or from the user's sweep if they ran one
  const cr = state.sweepFit ? state.sweepFit.crossings[0.4] :
    state.studyCross ? state.studyCross['fair_d5_aspect (P_end=0.4)'] : null;
  if (cr && Number.isFinite(cr.aspect)) {
    if (Number.isFinite(cr.lo) && Number.isFinite(cr.hi)) {
      el('rect', { x: X(cr.lo), y: m.t, width: Math.max(1, X(cr.hi) - X(cr.lo)), height: H - m.t - m.b, fill: COLORS.fair, 'fill-opacity': 0.15 }, svg);
    }
    el('line', { x1: X(cr.aspect), x2: X(cr.aspect), y1: m.t, y2: H - m.b, stroke: COLORS.fair }, svg);
    el('text', { x: X(cr.aspect) + 6, y: m.t + 14, fill: COLORS.fair, text: `fair d5${state.sweepFit ? ' (your sweep)' : ''}: L/s = ${fmt(cr.aspect)}` }, svg);
    if (Number.isFinite(cr.lo)) el('text', { x: X(cr.aspect) + 6, y: m.t + 29, fill: COLORS.fair, text: `[${fmt(cr.lo)}, ${fmt(cr.hi)}]` }, svg);
  }
  el('line', { x1: m.l, x2: W - m.r, y1: Y(0.2), y2: Y(0.2), stroke: '#999', 'stroke-dasharray': '2 3' }, svg);

  // solid-angle model
  const grid = geomspace(0.25, 2.5, 80);
  const sa = grid.map(solidAngleEnd);
  el('path', { d: grid.map((a, i) => `${i ? 'L' : 'M'}${X(a).toFixed(1)} ${Y(sa[i] / 2).toFixed(1)}`).join(''), fill: 'none', stroke: COLORS.end, 'stroke-opacity': 0.5, 'stroke-dasharray': '5 4' }, svg);
  el('path', { d: grid.map((a, i) => `${i ? 'L' : 'M'}${X(a).toFixed(1)} ${Y((1 - sa[i]) / 3).toFixed(1)}`).join(''), fill: 'none', stroke: COLORS.side, 'stroke-opacity': 0.5, 'stroke-dasharray': '5 4' }, svg);

  // study points
  if (state.study) {
    for (const r of state.study) {
      const pe = r.p_end_face, ps = r.p_side_face;
      errorBar(svg, X(r.aspect), Y(pe), Y(r.p_end_lo / 2), Y(r.p_end_hi / 2), COLORS.end, 'circle', false, `study L/s ${r.aspect}: each end ${fmt(pe)}`);
      errorBar(svg, X(r.aspect), Y(ps), Y((1 - r.p_end_hi) / 3), Y((1 - r.p_end_lo) / 3), COLORS.side, 'square', false, `study L/s ${r.aspect}: each side ${fmt(ps)}`);
    }
  }
  // browser points
  for (const b of state.browserPoints) {
    const r = b.row;
    if (!r.valid) continue;
    const tag = `${b.label}, ${r.valid} rolls`;
    errorBar(svg, X(r.aspect), Y(r.p_end_face), Y(r.p_end_lo / 2), Y(r.p_end_hi / 2), COLORS.end, 'diamond', true, `your run L/s ${fmt(r.aspect)}: each end ${fmt(r.p_end_face)} (${tag})`);
    errorBar(svg, X(r.aspect), Y(r.p_side_face), Y((1 - r.p_end_hi) / 3), Y((1 - r.p_end_lo) / 3), COLORS.side, 'diamond', true, `your run L/s ${fmt(r.aspect)}: each side ${fmt(r.p_side_face)} (${tag})`);
  }
  // current aspect marker
  el('line', { x1: X(state.aspect), x2: X(state.aspect), y1: m.t, y2: H - m.b, stroke: '#333', 'stroke-opacity': 0.35, 'stroke-width': 1 }, svg);

  // legend
  const lg = el('g', {}, svg);
  const items = [
    ['circle', COLORS.end, false, 'each end (study)'], ['square', COLORS.side, false, 'each side (study)'],
    ['diamond', COLORS.end, true, 'each end (your runs)'], ['diamond', COLORS.side, true, 'each side (your runs)'],
  ];
  items.forEach(([shape, c, f, label], i) => {
    const x = W - m.r - 170, y = m.t + 50 + i * 18;
    errorBar(lg, x, y, y, y, c, shape, f);
    el('text', { x: x + 12, y: y + 4, text: label }, lg);
  });
  const yl = m.t + 50 + items.length * 18;
  el('line', { x1: W - m.r - 178, x2: W - m.r - 162, y1: yl, y2: yl, stroke: '#888', 'stroke-dasharray': '5 4' }, lg);
  el('text', { x: W - m.r - 158, y: yl + 4, text: 'solid-angle model' }, lg);
}

function drawSensChart() {
  const svg = $('sens-chart');
  svg.innerHTML = '';
  const W = 720, rowH = 34, m = { l: 230, r: 20, t: 14, b: 40 };
  const H = m.t + m.b + rowH * SENS_VARIANTS.length;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const vals = [0.4];
  const studyByName = {};
  if (state.studySens) state.studySens.forEach((r, i) => { studyByName[SENS_VARIANTS[i]?.key] = r; vals.push(r.p_end_lo, r.p_end_hi); });
  for (const r of Object.values(state.browserSens)) if (r.valid) vals.push(r.p_end_lo, r.p_end_hi);
  let lo = Math.floor((Math.min(...vals) - 0.01) * 50) / 50, hi = Math.ceil((Math.max(...vals) + 0.01) * 50) / 50;
  const X = (v) => m.l + ((v - lo) / (hi - lo)) * (W - m.l - m.r);
  const g = el('g', { class: 'grid' }, svg);
  const step = hi - lo > 0.3 ? 0.1 : hi - lo > 0.12 ? 0.04 : 0.02;
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) {
    el('line', { x1: X(v), x2: X(v), y1: m.t, y2: H - m.b }, g);
    el('text', { x: X(v), y: H - m.b + 16, 'text-anchor': 'middle', text: v.toFixed(2) }, svg);
  }
  el('text', { x: (m.l + W - m.r) / 2, y: H - 6, 'text-anchor': 'middle', text: 'P(lands on either end face)' }, svg);
  el('line', { x1: X(0.4), x2: X(0.4), y1: m.t, y2: H - m.b, stroke: COLORS.fair, 'stroke-dasharray': '4 3' }, svg);
  SENS_VARIANTS.forEach((v, i) => {
    const y = m.t + rowH * i + rowH / 2;
    el('text', { x: m.l - 10, y: y + 4, 'text-anchor': 'end', text: v.name }, svg);
    const s = studyByName[v.key];
    if (s) hErrorBar(svg, X(s.p_end), y - 5, X(s.p_end_lo), X(s.p_end_hi), COLORS.end, 'circle', false, `study: ${fmt(s.p_end)}`);
    const b = state.browserSens[v.key];
    if (b && b.valid) hErrorBar(svg, X(b.p_end), y + 7, X(b.p_end_lo), X(b.p_end_hi), COLORS.you, 'diamond', true, `your run at L/s ${fmt(b.aspect)}: ${fmt(b.p_end)}`);
  });
  const lgY = m.t - 2;
  el('text', { x: m.l, y: lgY, text: '○ study (L/s 0.62)   ◆ your runs' + (Object.keys(state.browserSens).length ? ` (L/s ${fmt(Object.values(state.browserSens)[0].aspect)})` : '') }, svg);
}

// Horizontal error bar for the sensitivity chart.
function hErrorBar(svg, x, y, x0, x1, color, shape, filled, title) {
  el('line', { x1: x0, x2: x1, y1: y, y2: y, stroke: color }, svg);
  el('line', { x1: x0, x2: x0, y1: y - 3, y2: y + 3, stroke: color }, svg);
  el('line', { x1: x1, x2: x1, y1: y - 3, y2: y + 3, stroke: color }, svg);
  errorBar(svg, x, y, y, y, color, shape, filled, title);
}

// ==========================================================================
// Sweep and sensitivity runs
// ==========================================================================

async function runSweep() {
  cancelAll();
  setBusy(true);
  const lo = Math.max(0.25, Math.min(2.5, Number($('sw-min').value)));
  const hi = Math.max(0.25, Math.min(2.5, Number($('sw-max').value)));
  const n = Math.max(3, Math.min(30, Math.round(Number($('sw-n').value))));
  const rolls = Number($('sw-rolls').value);
  const aspects = geomspace(Math.min(lo, hi), Math.max(lo, hi), n);
  const params = clone(state.params), label = variantLabel();
  const total = aspects.length * rolls;
  const progress = new Array(aspects.length).fill(0);
  const rows = new Array(aspects.length).fill(null);
  const token = jobToken;
  setStatus(`Sweeping ${n} lengths × ${rolls.toLocaleString()} rolls (${label})…`);
  const t0 = performance.now();
  await Promise.all(aspects.map((a, i) => runRolls(a, rolls, params, (r, frac) => {
    progress[i] = frac * rolls; rows[i] = r;
    const done = progress.reduce((s, x) => s + x, 0);
    setProgress(done / total);
    setStatus(`Sweep: ${Math.round(done).toLocaleString()} of ${total.toLocaleString()} rolls`);
    renderSweepTable(aspects, rows);
  })));
  if (token !== jobToken) return;
  const fit = fitCrossing(rows.filter(Boolean), { nBoot: 500 });
  state.sweepFit = fit && Number.isFinite(fit.crossings[0.4].aspect) ? fit : null;
  rows.forEach((r) => state.browserPoints.push({ aspect: r.aspect, row: r, baseline: isBaseline(params), label }));
  renderSweepTable(aspects, rows, fit);
  drawSweepChart();
  setProgress(1);
  setStatus(`Sweep done in ${((performance.now() - t0) / 1000).toFixed(0)} s.`);
  setBusy(false);
}

function renderSweepTable(aspects, rows, fit) {
  let h = '<table class="sweep"><tr><th>L/s</th><th>rolls</th><th>P(either end)</th><th>95% CI</th><th>each end</th><th>each side</th></tr>';
  aspects.forEach((a, i) => {
    const r = rows[i];
    h += r ? `<tr><td>${fmt(a)}</td><td>${r.valid}</td><td>${fmt(r.p_end)}</td><td>${fmt(r.p_end_lo)}–${fmt(r.p_end_hi)}</td><td>${fmt(r.p_end_face)}</td><td>${fmt(r.p_side_face)}</td></tr>`
      : `<tr><td>${fmt(a)}</td><td colspan="5" class="muted">waiting</td></tr>`;
  });
  h += '</table>';
  if (fit) {
    const f = fit.crossings[0.4], c = fit.crossings[0.5];
    h += `<p><b>Fair d5:</b> L/s = ${fmt(f.aspect)} (95% CI ${fmt(f.lo)} to ${fmt(f.hi)}). ` +
      `<b>Coin point</b> (half the rolls on an end): L/s = ${fmt(c.aspect)} (${fmt(c.lo)} to ${fmt(c.hi)}).</p>`;
    if (!Number.isFinite(f.aspect)) h += '<p class="hint">The fair point is outside your range; widen the sweep so P(either end) passes 0.40.</p>';
  } else if (rows.every(Boolean)) {
    h += '<p class="hint">Not enough lengths with P(either end) between 0.15 and 0.75 to fit a fair point.</p>';
  }
  $('sweep-out').innerHTML = h;
}

async function runSensitivity() {
  cancelAll();
  setBusy(true);
  const aspect = state.aspect, rolls = Number($('sens-rolls').value);
  const token = jobToken;
  state.browserSens = {};
  const total = rolls * SENS_VARIANTS.length;
  const prog = {};
  setStatus(`Running seven table and throw conditions at L/s = ${fmt(aspect)}…`);
  await Promise.all(SENS_VARIANTS.map((v) => runRolls(aspect, rolls, paramsForVariant(v.key), (r, frac) => {
    prog[v.key] = frac * rolls;
    state.browserSens[v.key] = r;
    const done = Object.values(prog).reduce((s, x) => s + x, 0);
    setProgress(done / total);
    setStatus(`Conditions: ${Math.round(done).toLocaleString()} of ${total.toLocaleString()} rolls`);
    drawSensChart();
  })));
  if (token !== jobToken) return;
  setStatus('All seven conditions done.');
  setBusy(false);
}

// ==========================================================================
// 3D drawing (die preview and roll replay)
// ==========================================================================

const FACES = PRISM_FACES;

function camera(target, dist, azDeg, elDeg, w, h, fov = 0.9) {
  const az = (azDeg * Math.PI) / 180, elv = (elDeg * Math.PI) / 180;
  const eye = [target[0] + dist * Math.cos(elv) * Math.cos(az), target[1] + dist * Math.cos(elv) * Math.sin(az), target[2] + dist * Math.sin(elv)];
  const f = norm3(sub3(target, eye));
  const r = norm3(cross3(f, [0, 0, 1]));
  const u = cross3(r, f);
  const focal = (h / 2) / Math.tan(fov / 2);
  return {
    eye,
    project(p) {
      const d = sub3(p, eye);
      const z = dot3(d, f);
      return [w / 2 + (focal * dot3(d, r)) / z, h / 2 - (focal * dot3(d, u)) / z, z];
    },
  };
}
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a) => { const n = Math.hypot(...a); return a.map((x) => x / n); };
const mulMat = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];

function shade(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const f = (c) => Math.round(Math.min(255, c * k));
  return `rgb(${f(r)},${f(g)},${f(b)})`;
}

function drawDie(ctx, cam, verts, normals, mat, pos, opts = {}) {
  const light = norm3([0.4, -0.3, 1]);
  const wv = verts.map((v) => { const q = mulMat(mat, v); return [q[0] + pos[0], q[1] + pos[1], q[2] + pos[2]]; });
  // shadow straight down onto the table
  if (opts.shadow) {
    const sh = wv.map((p) => cam.project([p[0], p[1], 0]));
    const hull = convexHull(sh.map((p) => [p[0], p[1]]));
    const hgt = Math.max(0, Math.min(...wv.map((p) => p[2])));
    ctx.fillStyle = `rgba(0,0,0,${Math.max(0.05, 0.25 - hgt * 2)})`;
    ctx.beginPath(); hull.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); ctx.fill();
  }
  const center = wv.reduce((s, p) => [s[0] + p[0] / wv.length, s[1] + p[1] / wv.length, s[2] + p[2] / wv.length], [0, 0, 0]);
  FACES.forEach((idx, j) => {
    const nw = mulMat(mat, normals[j]);
    const fc = idx.reduce((s, i) => [s[0] + wv[i][0] / idx.length, s[1] + wv[i][1] / idx.length, s[2] + wv[i][2] / idx.length], [0, 0, 0]);
    if (dot3(nw, sub3(cam.eye, fc)) <= 0) return;
    const base = opts.binomial ? BASIN_COLORS[j] : j < 2 ? COLORS.end : COLORS.side;
    const k = 0.55 + 0.5 * Math.max(0, dot3(nw, light));
    ctx.fillStyle = opts.highlight === j ? '#ffd34d' : shade(base, k);
    ctx.strokeStyle = opts.binomial ? 'rgba(255,255,255,0.8)' : 'rgba(0,0,0,0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    idx.forEach((i, n) => { const p = cam.project(wv[i]); n ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]); });
    ctx.closePath(); ctx.fill(); ctx.stroke();
    if (opts.labels) {
      const p = cam.project(fc);
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.font = opts.preview && opts.binomial ? '600 14px system-ui, sans-serif' : '11px Roboto, sans-serif';
      if (opts.preview && opts.binomial && dot3(nw,norm3(sub3(cam.eye,fc))) < 0.17) return;
      ctx.textAlign = 'center';
      ctx.fillText((opts.binomial ? BINOMIAL_FACE_NAMES : FACE_LABELS)[j], p[0], p[1] + 4);
    }
  });
  return center;
}

function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const q of p) { while (lower.length >= 2 && cr(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (const q of p.reverse()) { while (upper.length >= 2 && cr(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

function drawTable(ctx, cam, center, half, stepM) {
  const x0 = Math.floor((center[0] - half) / stepM) * stepM, y0 = Math.floor((center[1] - half) / stepM) * stepM;
  ctx.strokeStyle = 'rgba(0,0,0,0.08)';
  ctx.lineWidth = 1;
  for (let x = x0; x <= center[0] + half; x += stepM) {
    const a = cam.project([x, center[1] - half, 0]), b = cam.project([x, center[1] + half, 0]);
    if (a[2] > 0 && b[2] > 0) { ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
  }
  for (let y = y0; y <= center[1] + half; y += stepM) {
    const a = cam.project([center[0] - half, y, 0]), b = cam.project([center[0] + half, y, 0]);
    if (a[2] > 0 && b[2] > 0) { ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
  }
}

function setupCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || canvas.width, h = canvas.clientHeight || canvas.height;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

let yaw = -48, pitch = 24, redraw = 0;
function initPreview() {
  const models = $('models');
  let drag;
  function rotate(a,b) {
    yaw = a % 360;
    pitch = clamp(b,-89.9,89.9);
    if (!redraw) redraw = requestAnimationFrame(() => { redraw = 0; drawPreview(); });
  }
  $('reset-view').addEventListener('click', () => rotate(-48,24));
  models.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0) return;
    models.setPointerCapture(e.pointerId);
    drag = { x:e.clientX, y:e.clientY, yaw, pitch };
  });
  models.addEventListener('pointermove', e => {
    if (drag && models.hasPointerCapture(e.pointerId)) {
      rotate(drag.yaw - (e.clientX - drag.x)*.8, drag.pitch + (e.clientY - drag.y)*.8);
    }
  });
  models.addEventListener('lostpointercapture', () => { drag = null; });
  models.addEventListener('keydown', e => {
    const next = {ArrowUp:[yaw,pitch+10], ArrowDown:[yaw,pitch-10], ArrowLeft:[yaw-10,pitch],
      ArrowRight:[yaw+10,pitch], Home:[-48,24]}[e.key];
    if (next) { e.preventDefault(); rotate(...next); }
  });
}

function drawPreview() {
  const canvas = $('die-preview');
  const { ctx, w, h } = setupCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const { verts, normals } = shapeGeometry(state.aspect, geometryParams());
  const size = Math.max(...verts.map(v => Math.hypot(...v)));
  const cam = camera([0, 0, 0], size * 4, yaw, pitch, w, h, 0.65);
  // Center and fit the projected outline even for long and very flat prisms.
  const project = cam.project;
  const pts = verts.map(project);
  const bounds = i => [Math.min(...pts.map(p=>p[i])), Math.max(...pts.map(p=>p[i]))];
  const [x0,x1] = bounds(0), [y0,y1] = bounds(1);
  const k = Math.min(.82*w/(x1-x0), .78*h/(y1-y0));
  cam.project = p => {
    const [x,y,z] = project(p);
    return [w/2 + (x-(x0+x1)/2)*k, h/2 + (y-(y0+y1)/2)*k, z];
  };
  drawDie(ctx, cam, verts, normals, [1,0,0,0,1,0,0,0,1], [0,0,0], {labels:true, preview:true, binomial:isBinomial()});
  if (isBinomial()) drawBasins($('basins'), verts, normals, yaw, pitch);
}

// ==========================================================================
// Watch one roll
// ==========================================================================

let replayRAF = 0;
async function watchRoll() {
  $('watch-card').hidden = false;
  $('watch').disabled = true;
  $('watch-status').textContent = 'Simulating one throw…';
  const aspect = state.aspect, params = geometryParams(), bin = isBinomial(), label = variantLabel();
  const rec = await recordOne(aspect, params);
  $('watch').disabled = state.busy || readyCount === 0;
  if (bin !== isBinomial() || $('watch-card').hidden) return;
  if (!rec || rec.type !== 'recorded') { $('watch-status').textContent = 'That throw could not be simulated.'; return; }
  cancelAnimationFrame(replayRAF);
  const canvas = $('viewer');
  const frames = rec.frames;
  const s = params.side_mm / 1000;
  const size = Math.max(aspect * s, s, (params.height_ratio || 0)*s);
  let target = frames[0].pos.slice();
  target[2] = 0;
  const t0 = performance.now();
  const tEnd = frames[frames.length - 1].t;
  const step = () => {
    const t = (performance.now() - t0) / 1000;
    let i = frames.findIndex((f) => f.t >= t);
    if (i < 0) i = frames.length - 1;
    const fr = frames[i];
    const { ctx, w, h } = setupCanvas(canvas);
    ctx.clearRect(0, 0, w, h);
    target = target.map((v, k) => (k < 2 ? v + (fr.pos[k] - v) * 0.08 : 0));
    const cam = camera([target[0], target[1], size * 0.6], size * 9, -60, 28, w, h, 0.9);
    drawTable(ctx, cam, target, size * 14, s);
    const last = i === frames.length - 1;
    drawDie(ctx, cam, rec.verts, rec.normals, fr.mat, fr.pos, { shadow: true, binomial: bin, labels: bin });
    ctx.fillStyle = '#555';
    ctx.font = '13px Roboto, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`t = ${fr.t.toFixed(2)} s`, 10, 20);
    if (!last) replayRAF = requestAnimationFrame(step);
    else {
      const what = !rec.settled ? 'It never settled within 6 seconds.'
        : rec.cocked ? 'It came to rest cocked, more than 5° off any face.'
        : `It came to rest on <b>${(bin ? BINOMIAL_FACE_NAMES : FACE_LABELS)[rec.face]}</b>${rec.face < 2 ? ' (an end)' : ' (a side)'} after ${tEnd.toFixed(2)} s.`;
      $('watch-status').innerHTML = `${what} ${bin ? 'L/w = ' + fmt(aspect,6) + ', h/w = ' + fmt(params.height_ratio,6) : 'L/s = ' + fmt(aspect)}, ${label}.`;
    }
  };
  $('watch-status').textContent = 'Rolling…';
  replayRAF = requestAnimationFrame(step);
}

// ==========================================================================
// Start
// ==========================================================================

const comparison = createComparison(applyGeometry);
initControls();
startPool();
loadStudy();
window.addEventListener('resize', () => { drawPreview(); });
