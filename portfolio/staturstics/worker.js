// Web Worker: loads MuJoCo (WebAssembly) once and runs batches of rolls.
import loadMujoco from './vendor/mujoco/mujoco.js';
import { rollBatch, recordRoll } from './sim-core.js?v=theory-1';

let mj = null;
const ready = loadMujoco().then((m) => { mj = m; postMessage({ type: 'ready' }); })
  .catch((e) => postMessage({ type: 'error', message: String(e && e.message || e) }));

onmessage = async (ev) => {
  const msg = ev.data;
  await ready;
  if (!mj) return;
  try {
    if (msg.type === 'batch') {
      const r = rollBatch(mj, msg.aspect, msg.n, msg.seed, msg.params);
      const counts = [0, 0, 0, 0, 0];
      let unsettled = 0, cocked = 0;
      for (let i = 0; i < msg.n; i++) {
        if (!r.settled[i]) { unsettled++; continue; }
        if (r.cocked[i]) { cocked++; continue; }
        counts[r.face[i]]++;
      }
      postMessage({ type: 'result', id: msg.id, n: msg.n, counts, unsettled, cocked });
    } else if (msg.type === 'record') {
      const r = recordRoll(mj, msg.aspect, msg.seed, msg.params);
      postMessage({ type: 'recorded', id: msg.id, ...r });
    }
  } catch (e) {
    postMessage({ type: 'error', id: msg.id, message: String(e && e.message || e) });
  }
};
