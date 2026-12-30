# Staturstics: prism dice simulator

A static web app, served at `/staturstics/`, that rolls a triangular-prism
die ("d5": two triangular ends, three rectangular sides) thousands of times in
a rigid-body physics simulation and shows how the die's length sets the odds
of each face. Everything runs in the visitor's browser; there is no server
code and nothing to build.

## Binomial die designer (default)

Design a physical die to approximate the normalized weights 1:4:6:4:1,
i.e. Binomial(4, 0.5). The triangular ends are A and E, the equal sloping
rectangles are B and D, and the rectangular base is C. Symmetry ensures
paired faces are equally likely under the symmetric throw model, in the
limit of many rolls. Two independently adjustable ratios are:

- L/w: prism length divided by triangle base width.
- h/w: isosceles triangle height divided by base width. The uniform
  centroid lies one-third of the height above the base.

### Theory, simulation and physical trials

**Theory solution** restores the default geometric solution. Following
[Baktash et al., §2.4.1](https://doi.org/10.1145/3731203), all five faces are
stable and every vertex is unstable on this homogeneous prism. For each
positive length and height, the centroid projects inside each face, and
each outward radial vertex direction supports just that vertex. With
uniform starting orientations and negligible momentum, each probability is
the corresponding solid angle at the centroid divided by 4π. The rotatable
sphere displays these regions. Drag either view or use the arrow keys.

The solver eliminates the height using the rectangular base's solid
angle, then bisects the length to match an end. This gives L/w ≈ 0.871559
and h/w ≈ 0.400213. Changing the width preserves the theoretical odds.
The full precision ratios drive the simulation and STL. The **Pilot shape**
button restores the previous exploratory ratios (0.730, 0.460).

**Optimize for throws** starts at the geometric solution, even if the
sliders have moved. It holds the chosen width, density, contact and throw
settings fixed throughout. The fitted ratios load automatically after
both independent checks finish. **Download STL** then exports the fitted
shape. A fresh fit uses new random seeds, so its result can vary.

| Roll budget | Per shape in round 1 | Per shape in round 2 | Fresh checks per shape | Total throws |
|---|---:|---:|---:|---:|
| Quick | 100 | 200 | 1,000 | 4,700 |
| Standard | 250 | 500 | 2,000 | 10,750 |
| Precise | 500 | 1,000 | 5,000 | 23,500 |

1. Sample nine shapes around the starting point using offsets of −0.35,
   zero and +0.35 in each log ratio. Fit two local planes in log odds for
   P(A or E) and P(C given neither end). Symmetry lets us pool A/E and
   B/D while tuning. Half-count corrections keep logits finite, and each
   sample is weighted by its estimated precision.
2. Minimize the fitted Pearson discrepancy for the combined ends, slopes
   and base over the sampled rectangle. Repeat around the new ratios with
   ±0.15 log offsets and twice as many throws per shape.
3. Freeze the candidate. Compare the original geometric solution and the
   fitted die on separate, fresh batches. Keep all five face frequencies
   unpooled. The comparison uses the five-face Pearson discrepancy and
   reports the largest absolute difference from target in percentage
   points. These checks never select the candidate. A local fit can miss
   the optimum or fail to improve the starting shape.

Only the candidate's completed validation enters the saved record and
CSV. Stopping a fit, a missing batch or more than 10% of a sample being
unsettled or cocked leaves the selected geometry and recorded rolls intact.
Fit validation displays differences from target. **Roll** runs MuJoCo
directly and displays differences from theory. The separate 3 × 3 search
ranks nearby shapes by
Pearson discrepancy per observation, sum((p_measured - p_target)^2 / p_target).
Use independent rolls to check any selected shape.

**Physical rolls** records the face resting on the table. Mark the unnumbered
print consistently, then tap faces or enter aggregate counts. Undo includes
bulk edits and clearing counts. Per-face Wilson intervals and fixed-target
Pearson tests are available beneath the comparison. The physical counts
and latest individual simulation run (including partial runs stopped after
valid samples) are stored per geometry in localStorage on this browser and
origin. Table and throw changes preserve the physical counts and flag a
previous simulation with different parameters. Save a CSV before clearing
site data, or before closing if storage is unavailable. Each CSV includes
raw counts, probabilities, simulation settings and dimensions for one shape.

Use the Experiment selector to restore the **original fair-d5 study**.
That mode retains the original equilateral mesh and reference data; the
new ratios do not alter the reference sweep or Python implementation.

Run the geometry and statistics unit checks with Node 22.7+:
```sh
node portfolio/staturstics/tools/test-geometry.mjs
node portfolio/staturstics/tools/test-experiments.mjs
node portfolio/staturstics/tools/test-optimizer.mjs
```

## Export a printable die

Select the desired experiment, ratios, and triangle width (size in mm), then
click **Download STL**. It produces a binary STL of the exact simulated
triangular prism with millimetre coordinates, the rectangular base at z=0,
and outward-facing triangles. Export works without waiting for the physics
engine. The mesh is an unmarked solid: no engraving, chamfers or rounded
edges are added. The simulation assumes uniform density; use solid infill
when testing a print against simulated odds, and remember that print
anisotropy, edge rounding, and table conditions can change the results.

Check the STL mesh, solid volume, dimensions, and face orientation:
```sh
node portfolio/staturstics/tools/test-stl.mjs
```

## Original fair-d5 study

- **Roll:** pick the length-to-side ratio L/s, a table and throw preset (or
  your own friction, bounce, size, density and throw ranges) and a number of
  rolls. Results update live: P(either end) with a 95% Wilson interval, each
  face's probability, a fair-d5 verdict, symmetry checks, and a comparison with
  the original study and the solid-angle model.
- **Watch one roll:** simulates one throw and replays it in 3D.
- **Face odds vs length:** the original 240,000-roll study with your runs
  added. You can run your own sweep of lengths; the fair point is fitted the
  same way as the study (logistic curve in log L/s, bootstrap interval).
- **How much does the table matter:** the study's seven table and throw
  conditions at L/s = 0.62, and a button to run all seven at your length.

## How it works

The physics is MuJoCo 4.2, the same engine and version as the Python study,
using Google DeepMind's official WebAssembly build (`vendor/mujoco/`,
Apache 2.0). The equilateral mode in `sim-core.js` is a port of `python/dice_sim.py`:
same MJCF model, contact settings, throw distribution, settling rule and
face classification. The binomial geometry uses the same physics and a new isosceles mesh. The page spreads batches of 50 dice across Web Workers
(one per CPU core, minus one). A typical laptop core does about 50 rolls a
second.

| file | role |
|---|---|
| `index.html`, `style.css` | page |
| `app.js` | controls, worker pool, charts, 3D replay |
| `optimizer.js` | two-stage shape fitting and independent validation with disjoint random seeds |
| `basins.js` | spherical visualization of the geometric probabilities |
| `comparison.js`, `experiments.js` | comparison charts, physical roll logs, storage and CSV export |
| `worker.js` | Web Worker that loads MuJoCo and runs batches |
| `sim-core.js` | geometry, MJCF, throws, settling, statistics (shared by browser and Node) |
| `data/` | results of the original Python study |
| `python/` | the original Python simulator and its README |
| `tools/node-sweep.mjs` | runs the browser code in Node and compares with the study |

## Check against the Python study

The browser code was run in Node (same WebAssembly build) at all 24 aspect
ratios of `data/sweep_results.csv`, 2,500 rolls each (60,000 rolls). Every
point agreed with the study within ordinary sampling noise: chi-square 19.7 on
24 degrees of freedom (p = 0.71), largest |z| = 1.5 apart from the 2.5 point
where both counts are a handful. No roll failed to settle and none came to
rest cocked. The fair-d5 length from that run is L/s = 0.627 (95% CI 0.618 to
0.636), against the study's 0.624 (0.619 to 0.628). Fed the study's own
counts, the JavaScript fitter returns the study's fair point and coefficients
exactly.

Individual rolls are not identical to Python's, because the random throws are
drawn with a different generator; only the statistics are meant to match.

## Verify

- Physics against the Python study (Node 18+, no install needed; uses the
  vendored build): `node portfolio/staturstics/tools/node-sweep.mjs 2500 0 4` (and
  workers 1 to 3 in parallel). Every |z| should be about 2 or less.
- In a browser: serve `portfolio/` with any static server (for example
  `npx serve portfolio` or `python3 -m http.server --directory portfolio`) and open `/staturstics/`. The
  status line should say "Physics engine ready". Open the page through a
  server, not as a `file://` URL, because module workers and WebAssembly
  need http.
- `/statistics/` is a meta-refresh redirect to `/staturstics/`.

## Hosting

Plain static files. The shared FastAPI application mounts `portfolio/` at
`/` using Starlette StaticFiles; Docker copies that directory into the image.
No special headers are needed: the page uses the single-threaded MuJoCo
build and runs several of them in parallel workers. Serve `.wasm` as
`application/wasm`.

Render auto-deploys `development/dual-site`. Both Superfluid and Hyperfluid
share the portfolio, including this app. The source simulator was imported
from commit `9cff48ee6dc4a0ad894d19ef32d9c074490c9463` on `main`.
