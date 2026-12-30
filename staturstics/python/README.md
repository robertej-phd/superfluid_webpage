# Prism dice simulator

Rigid-body Monte Carlo of dice rolls in MuJoCo, used to find face-landing
probabilities for custom dice shapes. First shape: a right prism with an
equilateral-triangle cross-section (a "d5": 2 triangular end faces, 3
rectangular side faces). Shape parameter: aspect ratio `L/s`
(prism length / triangle side).

## Headline results (baseline table and throw)

- Fair d5 (every face 0.20, i.e. P(either end) = 0.40): **L/s = 0.624**,
  95% CI 0.619 to 0.628 (statistical only). For a 16 mm triangle that is a
  10.0 mm long prism.
- "Coin" point (P(either end) = 0.50): L/s = 0.533 (0.529 to 0.537).
- At L/s = 1 (length equals side): each end ≈ 0.074, each side ≈ 0.284.
- The solid-angle model (face probability ∝ solid angle seen from the centre
  of mass) gets the trend right but is badly off: it puts the fair point
  near L/s ≈ 0.53 and, at the extremes, overstates the minority faces by
  several times. Real dynamics favour the dominant faces much more strongly.
- Sensitivity at L/s = 0.62 (10,000 rolls each), P(either end):

  | variant | P(end) | 95% CI |
  |---|---|---|
  | baseline (μ=0.35, e≈0.43) | 0.398 | 0.388–0.408 |
  | low friction μ=0.15 | 0.355 | 0.346–0.365 |
  | high friction μ=0.7 (felt-ish) | 0.439 | 0.429–0.449 |
  | dead table e≈0.24 | 0.379 | 0.369–0.388 |
  | bouncy table e≈0.72 | 0.412 | 0.402–0.422 |
  | gentle throw | 0.384 | 0.375–0.394 |
  | hard throw | 0.418 | 0.408–0.427 |

  Friction is the biggest lever. Across these conditions the fair L/s moves
  from roughly 0.58 (slick table) to 0.66 (felt), so the honest answer is
  "about 0.62, give or take 0.04 depending on the surface". The statistical
  CI is ten times narrower than that physical spread.

## Model

- MuJoCo 4.2 soft-contact rigid bodies, implicitfast integrator, dt = 0.5 ms
  (halving dt changed P(end) by 0.002, well inside the noise).
- Die: convex mesh, 16 mm triangle side, density 1200 kg/m³. Table: infinite
  plane. Sliding μ = 0.35, small torsional and rolling friction (condim 6).
- Restitution comes from contact damping ratio; `calibrate` drops a die flat
  from 10 cm and reports the effective coefficient of restitution
  (dampratio 0.35 → e ≈ 0.43, the baseline).
- Throw: uniform random orientation; lowest point 5–15 cm above the table;
  horizontal speed 0.3–1.0 m/s in a random direction; 0–0.5 m/s downward;
  spin 5–30 rad/s about a random axis.
- At rest = pose changes by < 0.2 mm and < 0.3° per 50 ms for 0.25 s.
  Result = the face whose outward normal points closest to straight down.
  Rolls that never settle within 6 s, or settle more than 5° off a face, are
  dropped and counted (none were unsettled; one cocked out of 240,000).
- Dice in a batch share a model but cannot collide with each other, so each
  roll is independent.
- CIs: Wilson score intervals per aspect. The fair-aspect estimate comes from
  a binomial GLM, logit P(end) quadratic in log(L/s), fitted where
  0.15 < P(end) < 0.75 and inverted; its CI is a 2,000-draw parametric
  bootstrap. Chi-square checks that the two ends match each other and the
  three sides match each other (they do: p-values look uniform).

## Files

- `dice_sim.py` – simulator, statistics and plots
- `sweep_results.csv` – 24 aspect ratios from 0.25 to 2.5, 10,000 rolls each
- `crossings.json` – fair-d5 and coin aspect ratios with bootstrap CIs
- `face_prob_vs_aspect.png` – per-face probability vs aspect, sim vs solid angle
- `sensitivity_aspect0.62.csv` / `.png` – friction, bounce and throw variants

## Running

```
python3 -m pip install mujoco numpy scipy matplotlib
python3 dice_sim.py calibrate                          # restitution check
python3 dice_sim.py single --aspect 0.62 --rolls 20000
python3 dice_sim.py sweep --rolls 10000                # ~8.5 min on 4 cores
python3 dice_sim.py sensitivity --aspect 0.62 --rolls 10000
python3 dice_sim.py replot                             # redraw from the CSV
```

Physical settings (friction, bounce, size, density, throw ranges, rest
thresholds) are the `Params` dataclass at the top of the script. Variants for
the sensitivity run are in `SENS_VARIANTS`.

## Changing the shape

Write a function like `make_tri_prism(aspect, side)` that returns
`(vertices, face_normals, face_labels)` for a convex solid with its centroid at
the origin, and point `shape_geometry()` at it. The physics, settling and
classification are generic. `summarize()` currently assumes faces 0–1 are the
"end" group, so adjust its grouping for a new shape (and `n_faces`). Non-uniform
density (weighted dice) would need an explicit `<inertial>` in `build_xml`.
