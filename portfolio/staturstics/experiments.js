// All public count and probability vectors use face order A, B, C, D, E.
export const MAX_ROLLS = 1_000_000_000;
const PREFIX = 'staturstics:experiments:v1:';
const total = counts => counts.reduce((a, b) => a + b, 0);
const validCount = n => Number.isSafeInteger(n) && n >= 0 && n <= MAX_ROLLS;
const validCounts = counts => Array.isArray(counts) && counts.length === 5 &&
  [...counts].every(validCount) && total(counts) <= MAX_ROLLS;

function validSimulation(sim) {
  return sim && validCounts(sim.counts) && typeof sim.label === 'string' &&
    sim.params && typeof sim.params === 'object' && !Array.isArray(sim.params) &&
    validCount(sim.unsettled ?? 0) && validCount(sim.cocked ?? 0) &&
    total(sim.counts) + (sim.unsettled ?? 0) + (sim.cocked ?? 0) <= MAX_ROLLS;
}

function keyFor({ aspect, height, width }) {
  if (![aspect, height, width].every(x => Number.isFinite(x) && x > 0)) {
    throw new RangeError('Invalid die dimensions.');
  }
  // Keep the exact solution separate from rounded slider settings, while
  // tolerating floating-point variation in the solver's last few digits.
  return PREFIX + [aspect.toFixed(10), height.toFixed(10), width].join('/');
}

export function createExperimentStore(storage) {
  const records = new Map();
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    for (let i = 0; i < storage?.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const raw = storage.getItem(key);
      try {
        const { geometry, counts, simulation } = JSON.parse(raw);
        if (key !== keyFor(geometry)) continue;
        const record = {
          geometry,
          counts: validCounts(counts) ? counts : [0, 0, 0, 0, 0],
          simulation: validSimulation(simulation) ? simulation : null,
        };
        if (total(record.counts) || record.simulation) records.set(key, record);
      } catch { /* Ignore corrupt entries without losing unrelated experiments. */ }
    }
  } catch { storage = null; }

  function get(geometry) {
    const record = records.get(keyFor(geometry));
    if (!record) return { counts: [0, 0, 0, 0, 0], simulation: null };
    return { counts: record.counts.slice(), simulation: structuredClone(record.simulation) };
  }

  function update(geometry, changes) {
    const key = keyFor(geometry);
    const record = { ...get(geometry), geometry: { ...geometry }, ...changes };
    const keep = total(record.counts) > 0 || record.simulation;
    records.delete(key);
    if (keep) records.set(key, record);
    try {
      if (keep) storage?.setItem(key, JSON.stringify(record));
      else storage?.removeItem(key);
    } catch { storage = null; } // Quota/privacy restrictions: keep working in memory.
    return get(geometry);
  }

  return {
    get,
    get persistent() { return Boolean(storage); },
    listGeometries() {
      return Array.from(records.values(), r => ({ ...r.geometry })).reverse();
    },
    setCounts(geometry, counts) {
      if (!validCounts(counts)) throw new RangeError('Invalid physical counts.');
      return update(geometry, { counts: counts.slice() });
    },
    saveSimulation(geometry, simulation) {
      if (!validSimulation(simulation)) throw new RangeError('Invalid simulation.');
      return update(geometry, { simulation: structuredClone(simulation) });
    },
  };
}

function csvCell(value) {
  if (typeof value !== 'string') return value ?? '';
  // Prevent spreadsheet formula evaluation of a label read from local storage.
  const safe = /^\s*[=+@-]/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

export function experimentCSV({ aspect, height, width }, { counts, simulation }, theory, target) {
  const physicalN = total(counts);
  const simN = simulation ? total(simulation.counts) : 0;
  const header = [
    'face', 'width_mm', 'length_mm', 'height_mm', 'L_over_w', 'h_over_w',
    'target_p', 'theory_p', 'simulation_count', 'simulation_valid', 'simulation_p',
    'physical_count', 'physical_total', 'physical_p', 'simulation_unsettled',
    'simulation_cocked', 'simulation_label', 'simulation_params_json',
  ];
  const rows = ['A', 'B', 'C', 'D', 'E'].map((face, i) => [
    face, width, aspect * width, height * width, aspect, height,
    target[i], theory[i], simulation?.counts[i], simulation ? simN : null,
    simN ? simulation.counts[i] / simN : null,
    counts[i], physicalN, physicalN ? counts[i] / physicalN : null,
    simulation?.unsettled, simulation?.cocked, simulation?.label, JSON.stringify(simulation?.params),
  ]);
  return [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
