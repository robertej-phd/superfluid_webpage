# Superfluid & Hyperfluid Systems

One FastAPI application, two hostnames, no database. The human pages and business services are shared. Only discovery varies. The repository is public: keep customer data, secrets and proprietary modules out of it and out of the image build context.

## Run locally

Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and use Python 3.12 or newer. From a checkout of the application branch:

```sh
uv sync --locked
cp .env.example .env  # first run only, don't overwrite an existing configuration
uv run --locked uvicorn app.main:create_app --factory --reload --port 8000
```

Open [Superfluid](http://superfluid.localhost:8000/) and [Hyperfluid](http://hyperfluid.localhost:8000/). If necessary add `127.0.0.1 superfluid.localhost hyperfluid.localhost` to your hosts file or use the Host header:

```sh
curl -i -H 'Host: superfluid.localhost' http://127.0.0.1:8000/llms.txt  # 404
curl -i -H 'Host: hyperfluid.localhost' http://127.0.0.1:8000/llms.txt  # 200
uv run --locked pytest -q
```

Try `/consulting` with a valid email and at least ten characters of project detail. Try `/printing` with a non-sensitive sample STL. By default, development validates forms, sends no email and shows a mock printing result without a price or job. The tests use simulated mail responses and an injected test engine, not live services.

## Code map

- [portfolio/](portfolio/) is the only public static tree, mounted last at `/` for legacy links. It includes the original graph exports, paper, project placeholders and calculator wrappers. Hosted calculators, videos and the embedded external thesis remain third-party dependencies. The local paper remains at `/public/main.pdf`. Firebase scaffolding is no longer used.
- [app/main.py](app/main.py) builds the application, routes requests and limits submissions. [app/templates/](app/templates/) contains human forms and agent guidance.
- [app/config.py](app/config.py) selects experimental features by exact hostname, not user agent. [app/inquiries.py](app/inquiries.py) validates inquiries and handles Resend. [app/quotes.py](app/quotes.py) defines the private integration boundary.
- [tests/](tests/) exercises baseline parity, discovery, legacy routes, validation, limits, mail and quoting. [render.yaml](render.yaml) describes the single Docker service.

## Configuration

Use environment variables or an untracked `.env` in the working directory. Restart after changes. No credentials are needed locally.

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_ENV` | `production` | Set `development` only locally. Development never contacts Resend, even with credentials. |
| `QUOTE_MODE` | unset | Set `proxy` to enable file-size estimates on both hosts. An injected engine takes precedence. |
| `RESEND_API_KEY` | unset | Resend sending key, required for production inquiries. |
| `MAIL_FROM` | unset | Plain sender address on a verified Resend domain. |
| `MAIL_TO` | unset | Plain destination address for private notifications. |
| `ENABLE_LLMS` | `true` | Enable `/llms.txt` on Hyperfluid only. |
| `ENABLE_AGENTS` | `true` | Enable Hyperfluid guidance, navigation manifest and optional WebMCP navigation. |
| `PORT` | `10000` in Docker | Injected by Render. Set `--port` when running Uvicorn directly. |

Omit missing mail values rather than setting invalid addresses. Production fails closed with HTTP 503 on submission if delivery is unconfigured or rejected. The customer is the reply-to, never the sender or recipient. Success means Resend accepted the request, not guaranteed delivery. No submissions are persisted or queued. Verify the sender in Resend using its supplied DNS records; keep existing mail records intact.

The experiment applies to `hyperfluid.systems`, `www.hyperfluid.systems` and, in development only, `hyperfluid.localhost`. Other names, including the Render hostname, use the baseline. Hostnames are public input, never authentication. Add future independent switches in `Settings.features`, guard each experimental route and test both conditions. Keep shared business logic outside the flags. Do not cache responses across hosts. On Hyperfluid with agent guidance enabled, `/agents.json` is a site-specific JSON directory of service pages. The homepage also registers an optional WebMCP `open_service` tool in supporting browsers. Its only argument, `service`, accepts `consulting` or `printing`. It navigates to the page without filling fields, submitting forms or uploading files. Ordinary links work independently of browser support. No standalone MCP server, OpenAPI, tracking or agent-specific transaction endpoints are enabled.

Both forms accept fixed-length requests and reject browser-reported cross-site posts. Consulting adds a honeypot. Each form allows five attempts per client address per fixed minute, in memory per process; restarts reset counters. Use one worker initially. Behind a proxy, verify distinct client addresses in staging: Uvicorn trusts loopback by default and may otherwise count proxy peers together. Configure `FORWARDED_ALLOW_IPS` only for verified trusted proxies that sanitize forwarded headers, never arbitrary clients. Use edge or shared limits before scaling out.

## Trying file-size estimates

Set `QUOTE_MODE=proxy` in your local `.env` with `APP_ENV=development` and restart the local server above. Visit `/printing` on both local hosts. Check the file-size disclaimer before and after upload. For a disposable boundary check run this in Bash with the server running:

```bash
for host in superfluid.localhost hyperfluid.localhost; do
  for bytes in 65536 65537; do
    head -c "$bytes" /dev/zero | curl -fsS -H "Host: $host" \
      -F 'model=@-;filename=sample.stl' -F material=PLA -F quantity=2 \
      http://127.0.0.1:8000/printing | grep 'Estimated total'
  done
done
```

Expect 9.45 USD then 9.65 USD on each host. Each request adds $4.75 once, plus $2.25 (PLA) or $3.00 (PETG) per copy and $0.10 per started 64 KiB per copy. Only file bytes count. The demo discards uploads, generates a fresh reference and does no geometry analysis. It creates no binding offer, job, order or payment.

To roll back, remove `QUOTE_MODE` from the environment and `.env` and restart. With no injected engine, verify the development mock or production unavailable page on both hosts.

## Integrating the printing engine

Production has no engine by default: the page directs users to consulting and rejects uploads. In a separate private package implement `QuoteEngine` with an authoritative `materials` tuple and `async submit(model, material, quantity)`. Provide a private factory that returns `create_app(engine=YourEngine())`; run Uvicorn with that factory instead, or inject an adapter to a private service. The stock Docker image contains only the public application. Do not put proprietary code or package access tokens in this repository.

- `model` is a binary stream positioned at the start. It is spooled in memory or system temporary storage outside the public tree and closed on request completion. Never reuse a submitted filename as a path. The current transport accepts one nonempty `.stl` up to 10 MiB, an offered material and quantity 1–9999. These are input limits, not pricing rules.
- The suffix is not proof of valid geometry. Before enabling a real engine, validate format and complexity inside an isolated, resource-limited worker. Do not run blocking geometry code on the event loop. Two uploads per process may run concurrently, with a 60-second overall timeout and a 15-second cooperative engine timeout. These do not stop CPU-bound code.
- Return `Quote(reference, total, currency)` with the engine's own decimal total, or copy the stream to private durable storage and enqueue work **before** returning `Pending(reference)`. Use opaque references and implement retention, deletion, authorized retrieval and job completion notifications in the private system. There is no queue or polling endpoint yet. The results page links to consulting for follow-up by reference.

## Docker and Render

```sh
docker build -t fluid-systems .
docker run --rm -p 127.0.0.1:10000:10000 fluid-systems
curl -f http://127.0.0.1:10000/healthz
```

The image uses the lockfile, runs as a non-root user and binds `0.0.0.0:$PORT`. It does not copy `.env`. For a local container preview pass `-e APP_ENV=development` before the image name.

1. Review, commit and push `development/dual-site` to GitHub. **Do not merge into a branch serving GitHub Pages yet**: the old root index has moved. Keep Pages serving the existing site through cutover.
2. For staging, create a Render Web Service from the development branch, runtime Docker, health path `/healthz`, `APP_ENV=production`. Alternatively use a Blueprint with [render.yaml](render.yaml) after setting its `branch` to the staging branch before syncing. The checked-in Blueprint targets `main` for steady-state deployment. Choose a plan and review costs before confirming. Use only one service for both domains.
3. Set the three mail variables in Render's environment, not GitHub. Review the build, check `/healthz`, the portfolio, graphs, PDF, consulting and the unavailable quote state on the `onrender.com` URL. Validate email separately with a controlled recipient before opening for business. Health checks verify the app, not email delivery.

## Squarespace DNS cutover (manual)

1. Record current DNS values, Pages settings and TTLs; lower TTLs in advance if possible. Check whether `dots` and `phded` depend on a wildcard or the old hosting. Preserve their targets explicitly. Do not change nameservers, unrelated subdomains, MX or TXT records.
2. In Render add both apex domains to the **same** service. Review any automatic `www` aliases or redirects. In Squarespace Domains → DNS Settings, use the exact current Render-provided records for each domain (`@` apex A or supported alias, `www` CNAME and verification records as instructed). Replace only conflicting parking, forwarding, old hosting or incompatible AAAA records. See [Render custom domains](https://render.com/docs/custom-domains).
3. Migrate Hyperfluid first. Verify DNS, Render verification and managed TLS before changing Superfluid. Check HTTPS and `/llms.txt` and `/agents` (200 on Hyperfluid, 404 on Superfluid), shared pages, PDF and both calculator subdomains. Keep the old host available through DNS propagation. Roll back by restoring the saved records if needed.
4. Once traffic is stable and old TTLs have expired, retire the Pages deployment, merge into `main` and point the same Render service at `main` with auto-deploy on commit. For a Blueprint sync the final branch setting. Future pushes rebuild the image; monitor the health check and use Render rollback for regressions. No GitHub Actions workflow is required.
