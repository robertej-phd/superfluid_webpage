import {
  BINOMIAL_LABELS as faces, BINOMIAL_ORDER as order, BINOMIAL_TARGET as target,
  geometricProbabilities, summarize, binomialFit, prismSTLFilename,
} from './sim-core.js?v=theory-1';
import { BASIN_COLORS } from './basins.js?v=theory-1';
import { createExperimentStore, experimentCSV, MAX_ROLLS } from './experiments.js?v=theory-1';

const $ = id => document.getElementById(id);
const pct = p => Number.isFinite(p) ? (100 * p).toFixed(2) + '%' : '—';
const sum = a => a.reduce((s, v) => s + v, 0);
const color = i => BASIN_COLORS[order[i]];
const pp = d => (d > 0.00005 ? '+' : d < -0.00005 ? '−' : '') + (100*Math.abs(d)).toFixed(2);
const gap = (a, b) => Math.max(...a.map((p,i) => Math.abs(p - b[i])));

export function download(data, type, filename) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([data], { type }));
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// Convert A–E display order to the engine's A,E,B,C,D order exactly once.
function statistics(counts, geometry) {
  if (!counts || !sum(counts)) return null;
  const byMesh = [];
  order.forEach((id,i) => { byMesh[id] = counts[i]; });
  const row = summarize(geometry.aspect, byMesh, sum(counts), 0, 0,
    { side_mm: geometry.width, height_ratio: geometry.height });
  return { ...row, fit: binomialFit(row), values: order.map(id => row.faces[id]) };
}

function probabilityChart(theory, sim, real) {
  const sets = [{ name:'Theory', kind:'theory', values:theory.map(p => ({p})) }];
  if (sim) sets.push({name:'Simulated', kind:'simulated', values:sim.values});
  if (real) sets.push({name:'Physical', kind:'observed', values:real.values});
  const scale = sets.some(s => s.values.some(v => v.p > 0.5)) ? 1 : 0.5;
  const height = p => 100 * p / scale + '%';
  const legend = sets.map(s => '<span><i class="' + s.kind + '"></i>' + s.name + '</span>').join('');
  const groups = faces.map((face, i) => {
    const bars = sets.map(({kind,values}) =>
      '<i class="' + kind + '" style="height:' + height(values[i].p) + '"></i>').join('');
    return '<div class="group" style="--face:' + color(i) + '">' + bars +
      '<i class="target-line" style="bottom:' + height(target[i]) + '"></i><b>' + face + '</b></div>';
  }).join('');
  return '<div class="distribution" aria-hidden="true"><div class="keys">' + legend +
    '<span><i class="target-key"></i>Target</span></div><div class="bars">' +
    [1, .5, 0].map(h => '<span class="axis-label" style="bottom:' + (100*h) + '%"><span>' + scale*h*100 + '%</span></span>').join('') +
    groups + '</div></div>';
}

function probabilityTable(theory, sim, real, reference) {
  const sample = (s,i) => s ? pct(s.values[i].p) + '<small>' + pp(s.values[i].p - reference[i]) + ' pp</small>' : '—';
  const names = ['end','slope','base','slope','end'];
  return '<table class="prob-table" aria-label="Landing probabilities by face"><thead><tr><th>Face</th>' +
    '<th>Target</th><th>Theory</th><th>Simulated</th><th>Physical</th></tr></thead><tbody>' +
    faces.map((f,i) => '<tr><th scope="row"><i style="background:' + color(i) + '"></i>' + f +
      '<span> ' + names[i] + '</span></th><td>' + pct(target[i]) + '</td><td>' + pct(theory[i]) +
      '</td><td>' + sample(sim,i) + '</td><td>' + sample(real,i) + '</td></tr>').join('') + '</tbody></table>';
}

function details(sim, real) {
  $('uncertainty').hidden = !sim && !real;
  if (!sim && !real) return;
  const interval = f => f ? pct(Math.max(0,f.lo)) + ' – ' + pct(Math.min(1,f.hi)) : '—';
  const summary = (s, label) => {
    if (!s) return '';
    const fit = s.fit;
    const p = x => x < 0.001 ? '&lt;0.001' : Math.min(1,x).toFixed(3);
    const test = s.valid >= 80 ? 'Target χ²(4) = ' + fit.chi2.toFixed(2) + ', p ' + p(fit.p) + '.' :
      'The target χ² test needs at least 80 rolls for five expected observations per face.';
    return '<p><b>' + label + '</b> · ' + s.valid.toLocaleString() + ' valid rolls · Largest gap from target ' +
      (fit.maxError*100).toFixed(2) + ' pp. ' + test + ' Pearson discrepancy per roll ' + fit.loss.toFixed(5) +
      (s.counts[0]+s.counts[1] >= 10 && s.counts[2]+s.counts[4] >= 10 ?
       '. Pair symmetry p-values A/E ' + p(s.chi2_p_ends) + ', B/D ' + p(s.chi2_p_slopes) : '') + '.</p>';
  };
  $('intervals').innerHTML = '<table class="prob-table"><thead><tr><th>95% Wilson</th><th>Simulated</th><th>Physical</th></tr></thead><tbody>' +
    faces.map((f,i) => '<tr><th>' + f + '</th><td>' + interval(sim?.values[i]) + '</td><td>' +
      interval(real?.values[i]) + '</td></tr>').join('') + '</tbody></table>' +
    summary(sim,'Simulation') + summary(real,'Physical') +
    '<p>Intervals are per face. Use independent rolls to test a design chosen by fitting the data.</p>';
}

export function createComparison(applyGeometry) {
  const store = createExperimentStore();
  let geometry, theory, params, record, pending, saved = [];
  const undo = [];
  const form = $('counts-form');
  const inputs = faces.map((f,i) => {
    const button = document.createElement('button');
    button.id = 'roll-' + f;
    button.type = 'button';
    button.style.setProperty('--face', color(i));
    button.innerHTML = '<b>' + f + '</b><span></span>';
    button.addEventListener('click', () => {
      const counts = record.counts.slice();
      counts[i]++;
      changeCounts(counts);
    });
    $('tally').appendChild(button);
    const label = document.createElement('label');
    label.textContent = f;
    const input = document.createElement('input');
    Object.assign(input, { id:'count-' + f, type:'number', min:0, max:MAX_ROLLS, step:1, required:true, inputMode:'numeric' });
    label.appendChild(input);
    $('count-fields').appendChild(label);
    return input;
  });

  function render() {
    const snapshot = pending || record.simulation;
    const sim = statistics(snapshot?.counts, geometry), real = statistics(record.counts, geometry);
    const error = gap(theory, target);
    $('headline').textContent = error < 1e-12 ? 'Theory matches the 1 : 4 : 6 : 4 : 1 target.' :
      'Largest gap between theory and target · ' + (error < .00005 ? '<0.01' : (100*error).toFixed(2)) + ' pp';
    const validation = sim && snapshot.validation === true;
    if (validation && JSON.stringify(params) === JSON.stringify(snapshot.params)) {
      $('headline').textContent = 'Fresh validation · largest gap from target ' +
        (100*sim.fit.maxError).toFixed(2) + ' pp across five faces.';
    }
    $('binomial-results').innerHTML = probabilityChart(theory, sim, real) + probabilityTable(theory, sim, real, validation ? target : theory);
    const notes = [];
    if (sim || real) notes.push('Signed differences are percentage points (pp) from ' + (validation ? 'target.' : 'theory.'));
    else notes.push('Theory assumes a uniform die, random orientation and negligible momentum.');
    if (snapshot) {
      notes.push('Simulation · ' + (sim?.valid || 0).toLocaleString() + ' valid · ' + snapshot.label + '.');
      if (snapshot.unsettled || snapshot.cocked) notes.push('Excluded ' + snapshot.unsettled + ' unsettled and ' + snapshot.cocked + ' cocked.');
      if (JSON.stringify(params) !== JSON.stringify(snapshot.params)) notes.push('Saved run used different physics settings.');
    }
    if (real) notes.push('Largest physical gap from target · ' + (100*real.fit.maxError).toFixed(2) + ' pp.');
    if (real && sim) notes.push('Largest physical vs simulated gap · ' +
      (100*gap(real.values.map(f=>f.p),sim.values.map(f=>f.p))).toFixed(2) + ' pp.');
    $('compare').textContent = notes.join(' ');
    details(sim,real);
  }

  function refreshSaved() {
    saved = store.listGeometries().filter(g => g.aspect>=.25 && g.aspect<=2.5 &&
      g.height>=.2 && g.height<=1.5 && g.width>=4 && g.width<=60);
    $('saved-row').hidden = !saved.length;
    const sel = $('saved-shapes');
    sel.replaceChildren(new Option('Load another shape…',''));
    saved.forEach((g,i) => {
      const count = sum(store.get(g).counts);
      const text = g.width + ' mm · ' + g.aspect.toFixed(6) + ' × ' + g.height.toFixed(6) + ' · ' +
        count.toLocaleString() + ' physical';
      sel.add(new Option(text, String(i)));
    });
    $('save-note').textContent = store.persistent ?
      'Counts and the latest simulation are saved per shape in this browser.' :
      'Storage unavailable. Download a CSV before closing this page.';
  }

  function updateTally() {
    const n = sum(record.counts);
    $('physical-total').textContent = n.toLocaleString() + (n === 1 ? ' roll' : ' rolls');
    faces.forEach((f,i) => {
      const button = $('roll-' + f);
      button.lastElementChild.textContent = record.counts[i].toLocaleString();
      button.setAttribute('aria-label','Record ' + f + ', current count ' + record.counts[i]);
      button.disabled = !form.hidden || n >= MAX_ROLLS;
    });
    $('undo').disabled = !form.hidden || !undo.length;
    $('clear-counts').disabled = !form.hidden || !n;
    $('edit-counts').disabled = !form.hidden;
  }

  function changeCounts(counts, remember = true) {
    if (remember) {
      undo.push(record.counts);
      if (undo.length > 1000) undo.shift();
    }
    record = store.setCounts(geometry,counts);
    form.hidden = true;
    updateTally();
    refreshSaved();
    render();
  }

  $('saved-shapes').addEventListener('change', e => {
    if (e.target.value !== '') applyGeometry(saved[Number(e.target.value)]);
    e.target.value = '';
  });
  $('undo').addEventListener('click', () => { if (undo.length) changeCounts(undo.pop(),false); });
  $('clear-counts').addEventListener('click', () => {
    if (window.confirm('Clear the physical roll counts for this shape?')) changeCounts([0,0,0,0,0]);
  });
  $('edit-counts').addEventListener('click', () => {
    inputs.forEach((input,i) => { input.value = record.counts[i]; });
    form.hidden = false;
    updateTally();
    inputs[0].focus();
    inputs[0].select();
  });
  $('cancel-counts').addEventListener('click', () => { form.hidden = true; updateTally(); });
  form.addEventListener('submit', e => {
    e.preventDefault();
    const counts = inputs.map(input => input.valueAsNumber);
    if (sum(counts) > MAX_ROLLS) {
      $('save-note').textContent = 'Enter at most ' + MAX_ROLLS.toLocaleString() + ' rolls in total.';
      return;
    }
    changeCounts(counts);
  });
  $('export-csv').addEventListener('click', () => {
    const view = { ...record, simulation: pending || record.simulation };
    const filename = prismSTLFilename(geometry.aspect, params).replace(/\.stl$/,'.csv');
    download(experimentCSV(geometry, view, theory, target),'text/csv;charset=utf-8',filename);
  });

  refreshSaved();
  return {
    setGeometry(aspect, physicalParams) {
      const next = { aspect, height: physicalParams.height_ratio, width: physicalParams.side_mm };
      if (!geometry || geometry.aspect !== aspect || geometry.width !== next.width || geometry.height !== next.height) {
        undo.length = 0;
        form.hidden = true;
      }
      params = physicalParams;
      geometry = next;
      theory = geometricProbabilities(aspect, geometry.height);
      record = store.get(geometry);
      pending = null;
      updateTally();
      render();
    },
    previewRun(row, runParams, label, {validation = false} = {}) {
      pending = { counts:order.map(id => row.counts[id]), label, validation, params:runParams,
        unsettled:row.unsettled, cocked:row.cocked };
      render();
    },
    finishRun() {
      if (!pending) return;
      if (sum(pending.counts)) record = store.saveSimulation(geometry,pending);
      pending = null;
      refreshSaved();
      render();
    },
  };
}
