import assert from 'node:assert/strict';
import { GEOMETRIC_SOLUTION, binomialFit } from '../sim-core.js';
import { FIT_LEVELS, fitBudget, optimizeDie } from '../optimizer.js';

// A known joint optimum. Both responses depend on both ratios. Return integer
// counts in the engine's A,E,B,C,D order, keeping C separate from the slopes.
const optimum = { aspect: .713, height: .477 };
function mock({aspect, height}, n, skew = false) {
  const x = Math.log(aspect / optimum.aspect), y = Math.log(height / optimum.height);
  const ends = Math.round(n / (1 + 7 * Math.exp(4*x - 1.2*y)));
  const base = Math.round((n - ends) / (1 + (4/3) * Math.exp(.6*x + 2.5*y)));
  const slopes = n - ends - base;
  const a = Math.floor(ends * (skew ? .8 : .5));
  const b = Math.floor(slopes * (skew ? .2 : .5));
  return { rolls:n, valid:n, counts:[a, ends-a, b, base, slopes-b] };
}

async function trial(level, skew = false, reverseChecks = false) {
  const calls = [], stages = [], seeds = new Set();
  const result = await optimizeDie({
    level, seed:0xffffffff,
    onStage: (name, shape) => stages.push({name, shape:{...shape}, offset:calls.length}),
    simulate: async (shape, n, seed) => {
      assert.ok(shape.aspect >= .25 && shape.aspect <= 2.5);
      assert.ok(shape.height >= .2 && shape.height <= 1.5);
      // Every group of 50 throws consumes one consecutive worker seed.
      for (let i = 0; i < n / 50; i++) {
        const key = ((seed + i) >>> 0) || 1;
        assert.ok(!seeds.has(key), 'reused a batch seed');
        seeds.add(key);
      }
      const check = stages.length === 3;
      const row = mock(shape, n, skew && !check);
      if (check && reverseChecks) {
        // Make the baseline nearly perfect and the proposal terrible. This must
        // never feed the check results back into candidate selection.
        row.counts = calls.length === 18 ? mock(optimum,n).counts : [0,0,0,n,0];
      }
      calls.push({shape:{...shape}, n, row:structuredClone(row)});
      return row;
    },
  });
  const {probe, check} = FIT_LEVELS[level];
  assert.deepEqual(stages.map(s=>s.offset), [0,9,18]);
  assert.deepEqual(stages[0].shape, GEOMETRIC_SOLUTION);
  assert.deepEqual(calls.map(c=>c.n), [...Array(9).fill(probe), ...Array(9).fill(2*probe), check, check]);
  assert.equal(calls.reduce((sum,c)=>sum+c.n,0), fitBudget(level));
  for (const {shape,offset} of stages.slice(0,2)) {
    const points = calls.slice(offset,offset+9).map(c=>c.shape);
    assert.equal(new Set(points.map(p=>JSON.stringify(p))).size, 9);
    assert.deepEqual(points[4], shape);
  }
  assert.deepEqual(calls[18].shape, GEOMETRIC_SOLUTION);
  assert.deepEqual(calls[19].shape, stages[2].shape);
  assert.deepEqual(result.shape, stages[2].shape);
  assert.deepEqual(result.initial, calls[18].row);
  assert.deepEqual(result.fitted, calls[19].row);
  return result;
}

for (const level of Object.keys(FIT_LEVELS)) {
  const {shape, initial, fitted} = await trial(level);
  assert.ok(Math.abs(shape.aspect - optimum.aspect) < .01);
  assert.ok(Math.abs(shape.height - optimum.height) < .01);
  assert.ok(binomialFit(fitted).loss < .01 * binomialFit(initial).loss);
  assert.deepEqual((await trial(level, true)).shape, shape);
  assert.deepEqual((await trial(level, false, true)).shape, shape);
}

const run = simulate => optimizeDie({level:'quick', seed:0, simulate});
for (const stop of [0, 9, 18, 19]) {
  let calls = 0;
  const r = await run((s,n) => calls++ === stop ? null : mock(s,n));
  assert.equal(r, null);
  assert.equal(calls, stop < 9 ? 9 : stop < 18 ? 18 : 20);
}
await assert.rejects(run(() => { throw new Error('worker failed'); }), /worker failed/);
await assert.rejects(run((s,n) => mock(s,n-1)), /batches failed/);
await assert.rejects(run((s,n) => ({...mock(s,n/2), rolls:n})), /settle/);
await assert.rejects(run((s,n) => n === FIT_LEVELS.quick.check ? mock(s,n-1) : mock(s,n)), /batches failed/);

// A flat response, even with empty groups, gives no reason to move.
const flat = await run((s,n) => ({rolls:n, valid:n, counts:[0,0,0,n,0]}));
assert.deepEqual(flat.shape, GEOMETRIC_SOLUTION);
console.log('Two-axis fitting, grouped counts, independent checks, budgets and failure handling passed.');
