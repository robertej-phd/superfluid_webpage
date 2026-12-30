#!/usr/bin/env python3
"""
Rigid-body dice simulator (MuJoCo) for estimating face-landing probabilities
of custom-shaped dice. Starts with right triangular prisms.

Shape: right prism with an equilateral-triangle cross-section of side `s`
and length L = aspect * s.  Faces:
    0  end face (+x)          1  end face (-x)
    2,3,4  rectangular side faces
A "fair d5" needs P(any end) = 2/5 = 0.40 (each face 0.20).

Many dice are simulated in one MuJoCo model at once; dice only collide with
the table, never with each other, so each die is an independent roll.

Usage examples
--------------
  python dice_sim.py calibrate                       # check restitution
  python dice_sim.py sweep --rolls 4000              # aspect-ratio sweep
  python dice_sim.py single --aspect 1.0 --rolls 20000
  python dice_sim.py sensitivity --aspect 0.9 --rolls 6000

To try a different solid, write a new `make_<shape>()` returning
(vertices, face_normals, face_labels) and point `shape_geometry()` at it;
everything else (throwing, settling, classifying, statistics) is generic.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import sys
import time
from dataclasses import dataclass, asdict, replace
from multiprocessing import Pool

import numpy as np

import mujoco

# --------------------------------------------------------------------------
# Parameters
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Params:
    side_mm: float = 16.0          # triangle side length
    density: float = 1200.0        # kg/m^3 (ABS / resin-ish)
    mu_slide: float = 0.35         # sliding friction, die on table
    mu_torsion: float = 0.003      # torsional friction (m)
    mu_roll: float = 0.0003        # rolling friction (m)
    # Soft-contact parameters. dampratio < 1 gives a bouncy contact; see
    # `calibrate` for the effective coefficient of restitution.
    timeconst: float = 0.004       # s
    dampratio: float = 0.35
    timestep: float = 0.0005       # s
    # Throw distribution
    drop_h: tuple = (0.05, 0.15)   # m, lowest point above table
    v_horiz: tuple = (0.3, 1.0)    # m/s, random direction
    v_down: tuple = (0.0, 0.5)     # m/s downward
    omega: tuple = (5.0, 30.0)     # rad/s, random axis
    t_max: float = 6.0             # s, give up after this
    # Settling criteria
    rest_dpos: float = 0.0002      # m moved per 50 ms snapshot
    rest_dang: float = 0.3         # degrees turned per 50 ms snapshot
    rest_hold: float = 0.25        # s continuously below thresholds
    cocked_deg: float = 5.0        # face normal must be within this of -z


# --------------------------------------------------------------------------
# Geometry
# --------------------------------------------------------------------------


def make_tri_prism(aspect: float, side: float):
    """Equilateral triangular prism, axis along body x, centroid at origin."""
    R = side / math.sqrt(3.0)                    # circumradius
    L = aspect * side
    angs = np.deg2rad([90.0, 210.0, 330.0])
    tri = np.stack([np.zeros(3), R * np.cos(angs), R * np.sin(angs)], axis=1)
    verts = np.concatenate([tri + [L / 2, 0, 0], tri - [L / 2, 0, 0]])
    normals = [np.array([1.0, 0, 0]), np.array([-1.0, 0, 0])]
    for a in np.deg2rad([150.0, 270.0, 30.0]):   # outward side normals
        normals.append(np.array([0.0, math.cos(a), math.sin(a)]))
    labels = ["end+", "end-", "side1", "side2", "side3"]
    return verts, np.array(normals), labels


def shape_geometry(aspect: float, p: Params):
    return make_tri_prism(aspect, p.side_mm / 1000.0)


def solid_angle_fractions(verts, normals):
    """Fraction of the full sphere each face subtends from the centroid
    (centre of mass for a uniform convex solid). A classic, crude
    'probability' predictor to compare the dynamics against."""
    out = []
    for n in normals:
        # vertices on this face
        d = verts @ n
        f = verts[np.isclose(d, d.max(), atol=1e-12)]
        c = f.mean(axis=0)
        # order around the face
        u = f[0] - c
        u /= np.linalg.norm(u)
        w = np.cross(n, u)
        ang = np.arctan2((f - c) @ w, (f - c) @ u)
        f = f[np.argsort(ang)]
        omega = 0.0
        for i in range(1, len(f) - 1):            # fan triangulation
            a, b, cc = f[0], f[i], f[i + 1]
            num = np.dot(a, np.cross(b, cc))
            la, lb, lc = map(np.linalg.norm, (a, b, cc))
            den = la * lb * lc + np.dot(a, b) * lc + np.dot(a, cc) * lb + np.dot(b, cc) * la
            omega += 2 * math.atan2(abs(num), den)
        out.append(omega / (4 * math.pi))
    return np.array(out)


# --------------------------------------------------------------------------
# Model construction
# --------------------------------------------------------------------------


def build_xml(aspect: float, n_dice: int, p: Params) -> str:
    verts, _, _ = shape_geometry(aspect, p)
    vstr = " ".join(f"{x:.9g}" for x in verts.ravel())
    sr = f"{p.timeconst} {p.dampratio}"
    fr = f"{p.mu_slide} {p.mu_torsion} {p.mu_roll}"
    bodies = []
    for i in range(n_dice):
        # dice never touch each other (contype/conaffinity), so spacing
        # only matters for readability
        bodies.append(
            f'<body name="d{i}" pos="{(i % 50) * 0.5} {(i // 50) * 0.5} 0.2">'
            f'<freejoint/><geom type="mesh" mesh="prism" density="{p.density}" '
            f'contype="1" conaffinity="2" condim="6" friction="{fr}" '
            f'solref="{sr}" priority="1"/></body>'
        )
    return f"""
<mujoco>
  <option timestep="{p.timestep}" integrator="implicitfast" gravity="0 0 -9.81"/>
  <asset><mesh name="prism" vertex="{vstr}"/></asset>
  <worldbody>
    <geom type="plane" size="0 0 1" contype="2" conaffinity="1"
          condim="6" friction="{fr}" solref="{sr}"/>
    {''.join(bodies)}
  </worldbody>
</mujoco>"""


def random_quats(rng, n):
    q = rng.normal(size=(n, 4))
    return q / np.linalg.norm(q, axis=1, keepdims=True)


def quat_to_mat(q):
    w, x, y, z = q.T
    return np.stack([
        1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
        2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
        2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
    ], axis=1).reshape(-1, 3, 3)


def uniform(rng, lohi, n):
    return rng.uniform(lohi[0], lohi[1], n)


def random_dirs(rng, n):
    v = rng.normal(size=(n, 3))
    return v / np.linalg.norm(v, axis=1, keepdims=True)


# --------------------------------------------------------------------------
# One batch of rolls
# --------------------------------------------------------------------------


def roll_batch(aspect: float, n: int, seed: int, p: Params):
    """Simulate n independent rolls. Returns dict of per-roll arrays."""
    rng = np.random.default_rng(seed)
    model = mujoco.MjModel.from_xml_string(build_xml(aspect, n, p))
    data = mujoco.MjData(model)
    verts, normals, _ = shape_geometry(aspect, p)

    # sanity: the compiler may move the geom frame to the mesh's inertial
    # frame, but the body frame is the authored one; normals are in body frame.
    quats = random_quats(rng, n)
    R = quat_to_mat(quats)
    lowest = (R @ verts.T)[:, 2, :].min(axis=1)        # z of lowest vertex
    h = uniform(rng, p.drop_h, n)
    vdir = rng.uniform(0, 2 * math.pi, n)
    vh = uniform(rng, p.v_horiz, n)
    vz = -uniform(rng, p.v_down, n)
    wdir = random_dirs(rng, n)
    wmag = uniform(rng, p.omega, n)

    qpos = data.qpos.reshape(n, 7)
    qvel = data.qvel.reshape(n, 6)
    for i in range(n):
        x0 = (i % 50) * 0.5
        y0 = (i // 50) * 0.5
        qpos[i, :3] = [x0, y0, h[i] - lowest[i]]
        qpos[i, 3:] = quats[i]
        qvel[i, :3] = [vh[i] * math.cos(vdir[i]), vh[i] * math.sin(vdir[i]), vz[i]]
        # free-joint angular velocity is expressed in the body frame
        qvel[i, 3:] = R[i].T @ (wdir[i] * wmag[i])
    mujoco.mj_forward(model, data)

    # Soft contacts leave a tiny high-frequency jitter in the velocities of a
    # die that is physically at rest, so "at rest" is judged by pose change
    # between snapshots taken every `snap` seconds.
    hold = np.zeros(n)
    done = np.zeros(n, bool)
    t_rest = np.full(n, np.nan)
    snap = 0.05
    step_per_snap = int(round(snap / p.timestep))
    prev_pos = data.xpos[1:].copy()
    prev_mat = data.xmat[1:].reshape(n, 3, 3).copy()
    for k in range(int(p.t_max / snap)):
        mujoco.mj_step(model, data, nstep=step_per_snap)
        pos = data.xpos[1:]
        mat = data.xmat[1:].reshape(n, 3, 3)
        dpos = np.linalg.norm(pos - prev_pos, axis=1)
        tr = np.einsum("nij,nij->n", mat, prev_mat)        # trace(R^T R_prev)
        dang = np.degrees(np.arccos(np.clip((tr - 1) / 2, -1, 1)))
        calm = (dpos < p.rest_dpos) & (dang < p.rest_dang)
        hold = np.where(calm, hold + snap, 0.0)
        newly = (hold >= p.rest_hold) & ~done
        t_rest[newly] = data.time
        done |= newly
        prev_pos = pos.copy()
        prev_mat = mat.copy()
        if done.all():
            break

    # classify: which face normal points most nearly straight down
    Rf = data.xmat[1:].reshape(n, 3, 3)               # body 0 is world
    nz = (Rf @ normals.T)[:, 2, :]                    # world z of each normal
    face = nz.argmin(axis=1)
    align = -nz.min(axis=1)
    cocked = align < math.cos(math.radians(p.cocked_deg))
    return dict(face=face, settled=done, cocked=cocked, t_rest=t_rest,
                align=align, wmag=wmag, vh=vh, h=h)


def _worker(args):
    aspect, n, seed, p = args
    return aspect, roll_batch(aspect, n, seed, p)


# --------------------------------------------------------------------------
# Statistics
# --------------------------------------------------------------------------


def wilson(k, n, z=1.96):
    if n == 0:
        return (float("nan"),) * 3
    ph = k / n
    den = 1 + z * z / n
    c = (ph + z * z / (2 * n)) / den
    hw = z * math.sqrt(ph * (1 - ph) / n + z * z / (4 * n * n)) / den
    return ph, c - hw, c + hw


def summarize(aspect, res_list, p, n_faces=5):
    face = np.concatenate([r["face"] for r in res_list])
    ok = np.concatenate([r["settled"] & ~r["cocked"] for r in res_list])
    n_total = len(face)
    f = face[ok]
    n = len(f)
    counts = np.bincount(f, minlength=n_faces)
    k_end = counts[0] + counts[1]
    pe, lo, hi = wilson(k_end, n)
    row = dict(aspect=aspect, rolls=n_total, valid=n,
               unsettled=int((~np.concatenate([r["settled"] for r in res_list])).sum()),
               cocked=int(np.concatenate([r["cocked"] & r["settled"] for r in res_list]).sum()),
               p_end=pe, p_end_lo=lo, p_end_hi=hi,
               p_end_face=pe / 2, p_side_face=(1 - pe) / 3)
    for j in range(n_faces):
        row[f"n_face{j}"] = int(counts[j])
    # symmetry check: ends equal to each other, sides equal to each other
    from scipy.stats import chisquare
    ends, sides = counts[:2], counts[2:]
    row["chi2_p_ends"] = float(chisquare(ends).pvalue) if ends.sum() else float("nan")
    row["chi2_p_sides"] = float(chisquare(sides).pvalue) if sides.sum() else float("nan")
    verts, normals, _ = shape_geometry(aspect, p)
    sa = solid_angle_fractions(verts, normals)
    row["p_end_solid_angle"] = float(sa[:2].sum())
    return row


def run_many(aspects, rolls, p, batch=250, seed0=12345, procs=None):
    jobs = []
    s = seed0
    for a in aspects:
        left = rolls
        while left > 0:
            m = min(batch, left)
            jobs.append((float(a), m, s, p))
            s += 1
            left -= m
    out = {float(a): [] for a in aspects}
    with Pool(procs or os.cpu_count()) as pool:
        for a, r in pool.imap_unordered(_worker, jobs):
            out[a].append(r)
    return [summarize(a, out[a], p) for a in sorted(out)]


def write_csv(rows, path):
    with open(path, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)


# --------------------------------------------------------------------------
# Crossing estimate: logistic regression of P(end) on log(aspect)
# --------------------------------------------------------------------------


def fit_crossing(rows, targets=(0.4, 0.5), window=(0.15, 0.75), n_boot=2000, seed=7):
    """Binomial GLM logit(P_end) = b0 + b1*log a + b2*(log a)^2 on points with
    P_end inside `window`; invert for each target. CI by parametric bootstrap."""
    from scipy.optimize import minimize
    a = np.array([r["aspect"] for r in rows])
    k = np.array([r["p_end"] * r["valid"] for r in rows]).round()
    n = np.array([r["valid"] for r in rows])
    pe = k / n
    m = (pe > window[0]) & (pe < window[1])
    x, k, n = np.log(a[m]), k[m], n[m]

    def fit(kk):
        X = np.stack([np.ones_like(x), x, x * x], 1)

        def nll(b):
            eta = X @ b
            return -(kk * eta - n * np.logaddexp(0, eta)).sum()
        return minimize(nll, np.zeros(3), method="BFGS").x

    def invert(b, t):
        grid = np.linspace(x.min(), x.max(), 4001)
        pr = 1 / (1 + np.exp(-(b[0] + b[1] * grid + b[2] * grid ** 2)))
        s = np.sign(pr - t)
        idx = np.where(np.diff(s) != 0)[0]
        if len(idx) == 0:
            return float("nan")
        i = idx[0]
        g = grid[i] + (t - pr[i]) * (grid[i + 1] - grid[i]) / (pr[i + 1] - pr[i])
        return float(math.exp(g))

    b = fit(k)
    rng = np.random.default_rng(seed)
    X = np.stack([np.ones_like(x), x, x * x], 1)
    pfit = 1 / (1 + np.exp(-(X @ b)))
    res = {}
    boots = {t: [] for t in targets}
    for _ in range(n_boot):
        kb = rng.binomial(n.astype(int), pfit)
        bb = fit(kb)
        for t in targets:
            boots[t].append(invert(bb, t))
    for t in targets:
        bt = np.array(boots[t])
        bt = bt[np.isfinite(bt)]
        res[t] = dict(aspect=invert(b, t), lo=float(np.percentile(bt, 2.5)),
                      hi=float(np.percentile(bt, 97.5)))
    return res, b


# --------------------------------------------------------------------------
# Commands
# --------------------------------------------------------------------------


def cmd_calibrate(args, p):
    """Drop a die end-face-down with no spin; measure first rebound height
    to get an effective coefficient of restitution e = sqrt(h1/h0)."""
    print("dampratio  e_eff   (die dropped flat from 10 cm)")
    for dr in [0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.6, 1.0]:
        pp = replace(p, dampratio=dr)
        model = mujoco.MjModel.from_xml_string(build_xml(1.0, 1, pp))
        data = mujoco.MjData(model)
        # rotate so the -x end face points down
        q = np.array([math.cos(math.pi / 4), 0, math.sin(math.pi / 4), 0])
        verts, _, _ = shape_geometry(1.0, pp)
        low = (quat_to_mat(q[None])[0] @ verts.T)[2].min()
        data.qpos[:3] = [0, 0, 0.10 - low]
        data.qpos[3:7] = q
        mujoco.mj_forward(model, data)
        z0 = data.qpos[2]
        zmin, rising, peak = z0, False, None
        for _ in range(int(1.0 / pp.timestep)):
            mujoco.mj_step(model, data)
            vz = data.qvel[2]
            if not rising and vz > 0:
                rising = True
                zmin = data.qpos[2]
            if rising and vz <= 0:
                peak = data.qpos[2]
                break
        rest_z = -low
        e = math.sqrt(max(peak - rest_z, 0) / (z0 - rest_z)) if peak else 0.0
        print(f"  {dr:5.2f}    {e:.3f}")


def cmd_single(args, p):
    rows = run_many([args.aspect], args.rolls, p, procs=args.procs)
    print(json.dumps(rows[0], indent=2))


def cmd_sweep(args, p):
    aspects = np.round(np.geomspace(args.amin, args.amax, args.n_aspects), 4)
    t0 = time.time()
    rows = run_many(aspects, args.rolls, p, procs=args.procs)
    print(f"sweep done in {time.time() - t0:.0f}s", file=sys.stderr)
    os.makedirs(args.out, exist_ok=True)
    write_csv(rows, os.path.join(args.out, "sweep_results.csv"))
    cross, beta = fit_crossing(rows)
    with open(os.path.join(args.out, "crossings.json"), "w") as fh:
        json.dump({"params": asdict(p),
                   "fair_d5_aspect (P_end=0.4)": cross[0.4],
                   "coin_aspect (P_end=0.5)": cross[0.5],
                   "logit_coefs": list(beta)}, fh, indent=2)
    print(json.dumps(cross, indent=2))
    plot_sweep(rows, cross, beta, os.path.join(args.out, "face_prob_vs_aspect.png"))


SENS_VARIANTS = {
    "baseline (mu=0.35, e~0.43)": {},
    "low friction (mu=0.15)": dict(mu_slide=0.15),
    "high friction (mu=0.7, felt-ish)": dict(mu_slide=0.7),
    "dead table (e~0.24)": dict(dampratio=0.6),
    "bouncy table (e~0.72)": dict(dampratio=0.15),
    "gentle throw": dict(drop_h=(0.02, 0.05), v_horiz=(0.1, 0.3), omega=(2.0, 8.0)),
    "hard throw": dict(drop_h=(0.15, 0.30), v_horiz=(1.0, 2.0), omega=(30.0, 60.0)),
}


def cmd_replot(args, p):
    """Redraw the sweep plot from sweep_results.csv without re-simulating."""
    with open(os.path.join(args.out, "sweep_results.csv")) as fh:
        rows = [{k: float(v) for k, v in r.items()} for r in csv.DictReader(fh)]
    with open(os.path.join(args.out, "crossings.json")) as fh:
        j = json.load(fh)
    cross = {0.4: j["fair_d5_aspect (P_end=0.4)"], 0.5: j["coin_aspect (P_end=0.5)"]}
    plot_sweep(rows, cross, j["logit_coefs"], os.path.join(args.out, "face_prob_vs_aspect.png"))


def cmd_sensitivity(args, p):
    rows = []
    for name, kw in SENS_VARIANTS.items():
        pp = replace(p, **kw)
        r = run_many([args.aspect], args.rolls, pp, procs=args.procs)[0]
        r = {"variant": name, **r}
        rows.append(r)
        print(f"{name:34s} P(end)={r['p_end']:.3f} [{r['p_end_lo']:.3f},{r['p_end_hi']:.3f}]"
              f"  unsettled={r['unsettled']} cocked={r['cocked']}", flush=True)
    os.makedirs(args.out, exist_ok=True)
    write_csv(rows, os.path.join(args.out, f"sensitivity_aspect{args.aspect}.csv"))
    plot_sensitivity(rows, args.aspect, os.path.join(args.out, f"sensitivity_aspect{args.aspect}.png"))


# --------------------------------------------------------------------------
# Plots
# --------------------------------------------------------------------------


def plot_sweep(rows, cross, beta, path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    a = np.array([r["aspect"] for r in rows])
    pe = np.array([r["p_end_face"] for r in rows])
    ps = np.array([r["p_side_face"] for r in rows])
    elo = np.array([r["p_end_lo"] for r in rows]) / 2
    ehi = np.array([r["p_end_hi"] for r in rows]) / 2
    slo = (1 - np.array([r["p_end_hi"] for r in rows])) / 3
    shi = (1 - np.array([r["p_end_lo"] for r in rows])) / 3
    sa = np.array([r["p_end_solid_angle"] for r in rows])

    fig, ax = plt.subplots(figsize=(8, 5), dpi=150)
    ax.errorbar(a, pe, yerr=[pe - elo, ehi - pe], fmt="o", ms=4, capsize=2,
                color="#2a6fdb", label="each end face (sim, 95% CI)")
    ax.errorbar(a, ps, yerr=[ps - slo, shi - ps], fmt="s", ms=4, capsize=2,
                color="#e0782b", label="each side face (sim, 95% CI)")
    ax.plot(a, sa / 2, "--", color="#2a6fdb", alpha=0.5, lw=1,
            label="each end face (solid-angle model)")
    ax.plot(a, (1 - sa) / 3, "--", color="#e0782b", alpha=0.5, lw=1,
            label="each side face (solid-angle model)")
    ax.axhline(0.2, color="gray", lw=0.8, ls=":")
    c = cross[0.4]
    if np.isfinite(c["aspect"]):
        ax.axvspan(c["lo"], c["hi"], color="green", alpha=0.15)
        ax.axvline(c["aspect"], color="green", lw=1)
        ax.text(c["aspect"], 0.62, f"  fair d5\n  L/s = {c['aspect']:.3f}\n"
                f"  [{c['lo']:.3f}, {c['hi']:.3f}]", color="green", va="top", fontsize=9)
    ax.set_xscale("log")
    ticks = [0.3, 0.5, 0.7, 1, 1.5, 2, 3]
    ax.set_xticks([t for t in ticks if a.min() * 0.95 <= t <= a.max() * 1.05])
    ax.get_xaxis().set_major_formatter(matplotlib.ticker.ScalarFormatter())
    ax.get_xaxis().set_minor_formatter(matplotlib.ticker.NullFormatter())
    ax.set_xlabel("aspect ratio  L / s  (prism length / triangle side)")
    ax.set_ylabel("probability of landing on a given face")
    ax.set_title("Equilateral triangular prism die: face probability vs length")
    ax.set_ylim(0, 0.65)
    ax.legend(fontsize=8, loc="upper right")
    ax.grid(alpha=0.3, which="both")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def plot_sensitivity(rows, aspect, path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    names = [r["variant"] for r in rows]
    pe = np.array([r["p_end"] for r in rows])
    lo = np.array([r["p_end_lo"] for r in rows])
    hi = np.array([r["p_end_hi"] for r in rows])
    fig, ax = plt.subplots(figsize=(8, 4), dpi=150)
    y = np.arange(len(rows))[::-1]
    ax.errorbar(pe, y, xerr=[pe - lo, hi - pe], fmt="o", capsize=3, color="#2a6fdb")
    ax.axvline(0.4, color="green", ls=":", lw=1, label="fair d5 (0.40)")
    ax.set_yticks(y)
    ax.set_yticklabels(names)
    ax.set_xlabel("P(lands on either end face)")
    ax.set_title(f"Sensitivity to table and throw, L/s = {aspect}")
    ax.legend(fontsize=8)
    ax.grid(alpha=0.3)
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--procs", type=int, default=None)
    ap.add_argument("--out", default=os.path.dirname(os.path.abspath(__file__)))
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("calibrate")
    sub.add_parser("replot")
    s = sub.add_parser("single")
    s.add_argument("--aspect", type=float, required=True)
    s.add_argument("--rolls", type=int, default=5000)
    s = sub.add_parser("sweep")
    s.add_argument("--amin", type=float, default=0.25)
    s.add_argument("--amax", type=float, default=2.5)
    s.add_argument("--n-aspects", type=int, default=24)
    s.add_argument("--rolls", type=int, default=10000)
    s = sub.add_parser("sensitivity")
    s.add_argument("--aspect", type=float, required=True)
    s.add_argument("--rolls", type=int, default=5000)
    args = ap.parse_args()
    p = Params()
    {"calibrate": cmd_calibrate, "single": cmd_single, "replot": cmd_replot,
     "sweep": cmd_sweep, "sensitivity": cmd_sensitivity}[args.cmd](args, p)


if __name__ == "__main__":
    main()
