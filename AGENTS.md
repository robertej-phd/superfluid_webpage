# Notes for agents working in this repo

Personal site: a static landing page (`index.html`, "Cool Stuff") with
buttons linking to small projects in subfolders. No build step anywhere;
every folder is plain HTML/CSS/JS served as-is.

## Layout

| path | what it is |
|---|---|
| `index.html` | landing page; each project is one `<a>` in `#button-container` (`class="complete"` = live, `class="in-progress"` = placeholder) |
| `staturstics/` | prism dice simulator, runs MuJoCo (WebAssembly) in the browser; see `staturstics/README.md` |
| `statistics/` | redirect to `staturstics/` (the button is spelled "Staturstics" on purpose) |
| `knowledge-graphs/`, `thesis/`, `phded/`, `dots/` | other projects (`phded/` and `dots/` embed apps hosted elsewhere) |
| `template/` | placeholder page used by in-progress buttons |
| `public/` | older Firebase Hosting root (`firebase.json` serves only this folder); not the landing page above |

## How the site deploys (as of 2026-12-30)

- Until 2026-12-15, `.github/workflows/static.yml` deployed the whole repo
  root to GitHub Pages on every push to `main`. The last Pages deployment
  (2025-03-16) reported the URL `http://superfluid.systems/`.
- Commit `f96db42` (2026-12-15) removed all workflows, including that one,
  so **pushing to `main` currently deploys nothing**. GitHub Pages is still
  enabled on the repo. To deploy again, restore `static.yml` from `f96db42^`
  or switch Pages to "deploy from branch: main / root" in the repo settings.
- Firebase config (`.firebaserc`, `firebase.json`) deploys only `public/`, and
  its CI workflow was removed in the same commit.
- Which host serves hyperfluid.systems was not verifiable from inside an
  agent sandbox; check the domain's DNS and the Pages custom-domain setting.

## Conventions

- Keep projects self-contained in their own folder with relative links, so
  they work at any base path.
- Vendored third-party files stay unmodified and are documented in a README
  next to them (see `staturstics/vendor/mujoco/README.md`).
- Work on a branch and open a PR; merging to `main` is what publishes once a
  deploy workflow exists.
