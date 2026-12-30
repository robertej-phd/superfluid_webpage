// Run the browser simulation code in Node (same MuJoCo WebAssembly build)
// and compare it with the Python study in ../data/sweep_results.csv.
//
//   node staturstics/tools/node-sweep.mjs [rollsPerAspect=2500] [workerIndex=0] [nWorkers=1]
//
// Prints one line per aspect ratio with both P(either end) values and the
// z-score of the difference. Run several copies with different workerIndex
// values to use more cores.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import loadMujoco from '../vendor/mujoco/mujoco.js';
import { rollBatch, DEFAULT_PARAMS, summarize } from '../sim-core.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const rolls = Number(process.argv[2] || 2500);
const idx = Number(process.argv[3] || 0);
const nw = Number(process.argv[4] || 1);
const mj = await loadMujoco();
const study = fs.readFileSync(path.join(here, '../data/sweep_results.csv'), 'utf8').trim().split('\n').slice(1)
  .map((l) => l.split(',')).map((v) => ({ aspect: +v[0], valid: +v[2], p_end: +v[5] }));

for (let i = idx; i < study.length; i += nw) {
  const s = study[i];
  const counts = [0, 0, 0, 0, 0];
  let unsettled = 0, cocked = 0, seed = 1000 * i + 77;
  for (let left = rolls; left > 0; left -= 250) {
    const m = Math.min(250, left);
    const r = rollBatch(mj, s.aspect, m, seed++, DEFAULT_PARAMS);
    for (let k = 0; k < m; k++) {
      if (!r.settled[k]) { unsettled++; continue; }
      if (r.cocked[k]) { cocked++; continue; }
      counts[r.face[k]]++;
    }
  }
  const row = summarize(s.aspect, counts, rolls, unsettled, cocked, DEFAULT_PARAMS);
  const pool = (row.p_end * row.valid + s.p_end * s.valid) / (row.valid + s.valid);
  const se = Math.sqrt(Math.max(pool * (1 - pool), 1e-12) * (1 / row.valid + 1 / s.valid));
  console.log(`${s.aspect.toFixed(4)}  python ${s.p_end.toFixed(4)}  browser ${row.p_end.toFixed(4)}  z ${((row.p_end - s.p_end) / se).toFixed(2)}`);
}
