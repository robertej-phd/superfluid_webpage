import assert from 'node:assert/strict';
import { createExperimentStore, experimentCSV, MAX_ROLLS } from '../experiments.js';

class FakeStorage extends Map {
  get length() { return this.size; }
  key(i) { return [...this.keys()][i]; }
  getItem(k) { return this.get(k) ?? null; }
  setItem(k, v) { this.set(k, v); }
  removeItem(k) { this.delete(k); }
}

const g = { aspect: .8715590017616288, height: .40021343534780873, width: 16 };
const rounded = { ...g, aspect: .871559 };
const zero = [0, 0, 0, 0, 0];
const target = [1/16, 4/16, 6/16, 4/16, 1/16];
const counts = [1, 4, 6, 4, 1];
const simulation = {
  counts: [10, 19, 39, 21, 11], label: 'baseline, "sample"',
  params: { mu_slide: .35, omega: [5, 30] }, unsettled: 2, cocked: 1,
};
const storage = new FakeStorage();
const db = createExperimentStore(storage);
assert.equal(db.persistent, true);
assert.deepEqual(db.get(g), { counts: zero, simulation: null });
db.setCounts(g, counts);
db.saveSimulation(g, { ...simulation, counts: [3, 4, 5, 6, 7] });
const result = db.saveSimulation(g, simulation);
assert.deepEqual(result, { counts, simulation });
result.counts[0] = 99;
result.simulation.params.omega[0] = 99;
assert.deepEqual(db.get(g), { counts, simulation });
assert.deepEqual(db.listGeometries(), [g]);
for (const other of [rounded, { ...g, height: .40021344 }, { ...g, width: 20 }]) {
  assert.deepEqual(db.get(other), { counts: zero, simulation: null });
}
db.setCounts(rounded, counts);
assert.deepEqual(db.listGeometries(), [rounded, g]);
db.setCounts(rounded, zero);
assert.equal(storage.size, 1);
const restored = createExperimentStore(storage);
assert.deepEqual(restored.get(g), { counts, simulation });
assert.deepEqual(restored.listGeometries(), [g]);
assert.deepEqual(restored.setCounts(g, zero), { counts: zero, simulation });

for (const bad of [null, [], [1,2,3,4], new Array(5), [0,0,0,0,0,0],
                   ...[-1, 1.5, NaN, Infinity, 2 ** 53, '10', MAX_ROLLS].map(n => [n,1,0,0,0])]) {
  assert.throws(() => db.setCounts(g, bad), RangeError);
  assert.throws(() => db.saveSimulation(g, { ...simulation, counts: bad }), RangeError);
}
assert.throws(() => db.saveSimulation(g, { ...simulation, cocked: -2 }), RangeError);
assert.throws(() => db.get({ ...g, width: NaN }), RangeError);
const key = storage.key(0);
storage.setItem(key, JSON.stringify({ geometry: g, counts, simulation: { ...simulation, params: null } }));
assert.deepEqual(createExperimentStore(storage).get(g), { counts, simulation: null });
storage.setItem(key, '{');
assert.deepEqual(createExperimentStore(storage).listGeometries(), []);
storage.setItem = () => { throw new Error('Quota exceeded'); };
const limited = createExperimentStore(storage);
limited.setCounts(g, counts);
assert.equal(limited.persistent, false);
assert.deepEqual(limited.get(g).counts, counts);
for (const blocked of [null, { get length() { throw new Error('Blocked'); } }]) {
  const temp = createExperimentStore(blocked);
  assert.equal(temp.persistent, false);
  assert.deepEqual(temp.saveSimulation(g, simulation), { counts: zero, simulation });
}

const csv = experimentCSV(g, db.get(g), target, target);
const lines = csv.trim().split('\r\n');
assert.equal(lines.length, 6);
assert.deepEqual(lines.slice(1).map(row => row[0]), ['A', 'B', 'C', 'D', 'E']);
assert.ok(lines[1].includes([g.aspect, g.height, 1/16, 1/16, 10, 100, .1, 1, 16, 1/16, 2, 1].join(',')));
assert.ok(lines[1].endsWith('"baseline, ""sample""","{""mu_slide"":0.35,""omega"":[5,30]}"'));
const empty = experimentCSV(g, db.get(rounded), target, target);
assert.doesNotMatch(empty, /undefined|NaN|Infinity|null/);
assert.ok(empty.split('\r\n')[1].endsWith(',,,,0,0,,,,,'));
console.log('Geometry isolation, snapshots, validation, local storage fallback and CSV passed.');
