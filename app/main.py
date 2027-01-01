import asyncio
from pathlib import Path
from time import monotonic

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, PlainTextResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import ValidationError
from starlette.routing import Route

from .printing_mcp import CARD_TYPE, CATALOG_TYPE, PrintingMCP, catalog, server_card

from .config import Settings
from .stencils import router as stencils_router
from .inquiries import Inquiry, notify
from .quotes import MAX_MODEL, PreviewEngine, ProxyEngine, QuoteEngine, process_upload

ROOT = Path(__file__).resolve().parent.parent
templates = Jinja2Templates(directory=ROOT / "app/templates")


class FormLimit:
    def __init__(self, limit=5):
        self.limit = limit
        self.reset = monotonic() + 60
        self.counts: dict[str, int] = {}

    def check(self, request: Request, max_bytes: int):
        if monotonic() >= self.reset:
            self.counts.clear()
            self.reset = monotonic() + 60
        address = request.client.host if request.client else "unknown"
        if self.counts.get(address, 0) >= self.limit or len(self.counts) >= 1000:
            raise HTTPException(429, "Please try again in a minute.", headers={"Retry-After": "60"})
        self.counts[address] = self.counts.get(address, 0) + 1
        length = request.headers.get("content-length", "")
        if not length.isdecimal() or "transfer-encoding" in request.headers:
            raise HTTPException(411, "A fixed request length is required.")
        if len(length) > 10 or int(length) > max_bytes:
            raise HTTPException(413, "Request too large.")
        if request.headers.get("sec-fetch-site") == "cross-site":
            raise HTTPException(403, "Submit from this site.")


def create_app(settings: Settings | None = None, engine: QuoteEngine | None = None) -> FastAPI:
    settings = settings or Settings()
    inquiries = FormLimit()
    uploads = FormLimit()
    slots = asyncio.Semaphore(2)
    if engine is None:
        if settings.quote_mode == "proxy":
            engine = ProxyEngine()
        elif settings.development:
            engine = PreviewEngine()
    preview = isinstance(engine, PreviewEngine)
    if preview and not settings.development:
        raise ValueError("Preview engine requires development mode")

    mcp = PrintingMCP(settings, engine, FormLimit(limit=120))
    app = FastAPI(openapi_url=None, lifespan=mcp.lifespan)
    app.router.routes.append(Route("/mcp", mcp, methods=["GET", "POST", "DELETE"]))

    @app.get("/mcp/server-card")
    async def card(request: Request):
        return JSONResponse(server_card(mcp.base(request)), media_type=CARD_TYPE,
                            headers={"Cache-Control": "no-store"})

    @app.get("/.well-known/ai-catalog.json")
    @app.get("/.well-known/ard.json")
    async def discovery(request: Request):
        return JSONResponse(catalog(mcp.base(request)), media_type=CATALOG_TYPE,
                            headers={"Cache-Control": "no-store"})

    @app.get("/healthz")
    async def health():
        return {"status": "ok"}

    def consulting_page(request: Request, status=200, **context):
        return templates.TemplateResponse(
            request, "consulting.html", {"development": settings.development, "values": {}, **context},
            status_code=status, headers={"Cache-Control": "no-store"},
        )

    @app.get("/consulting")
    async def consulting(request: Request):
        return consulting_page(request)

    @app.get("/consulting/thanks")
    async def thanks(request: Request):
        return consulting_page(request, success=True)

    @app.post("/consulting")
    async def submit(request: Request):
        inquiries.check(request, 65536)
        async with request.form(max_files=0, max_fields=5) as form:
            try:
                inquiry = Inquiry.model_validate(dict(form))
            except ValidationError as error:
                fields = ", ".join(str(item["loc"][0]) for item in error.errors())
                return consulting_page(request, 422, values=form, error=f"Please check: {fields}.")
            if not await notify(settings, inquiry):
                return consulting_page(request, 503, values=form, error="Could not send. Please try again later.")
        return RedirectResponse("/consulting/thanks", status_code=303)

    @app.get("/printing")
    @app.post("/printing")
    async def printing(request: Request):
        result = None
        if request.method == "POST":
            if engine is None:
                raise HTTPException(503, "Online quotes are not available.")
            uploads.check(request, MAX_MODEL + 16384)
            if slots.locked():
                raise HTTPException(503, "Busy. Please retry later.")
            try:
                async with slots, asyncio.timeout(60):
                    result = await process_upload(request, engine)
            except TimeoutError as exc:
                raise HTTPException(408, "Upload timed out.") from exc
        return templates.TemplateResponse(
            request, "printing.html",
            {
                "materials": engine.materials if engine is not None else (),
                "preview": preview,
                "proxy": isinstance(engine, ProxyEngine),
                "result": result,
            },
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/llms.txt")
    async def llms(request: Request):
        features = settings.features(request.url.hostname)
        if "llms" not in features:
            raise HTTPException(404)
        text = "# Hyperfluid Systems\n\n- [Portfolio](/)\n- [Consulting](/consulting)\n- [3D printing](/printing)\n"
        if "agents" in features:
            text += "- [Agent guidance](/agents)\n- [Navigation manifest](/agents.json)\n"
        if mcp.available(request):
            text += "- [3D printing MCP server card](/mcp/server-card) — read-only demo estimates via /mcp.\n"
        return PlainTextResponse(text, headers={"Cache-Control": "no-store"})

    @app.get("/agents.json")
    async def navigation_manifest(request: Request):
        if "agents" not in settings.features(request.url.hostname):
            raise HTTPException(404)
        return JSONResponse({
            "guidance": "/agents",
            **({"mcp": {"card": "/mcp/server-card", "endpoint": "/mcp"}} if mcp.available(request) else {}),
            "pages": [
                {"title": "Consulting inquiry", "url": "/consulting"},
                {"title": "3D printing availability and quotes", "url": "/printing"},
            ],
        }, headers={"Cache-Control": "no-store"})

    @app.get("/navigation.js")
    async def navigation(request: Request):
        enabled = "agents" in settings.features(request.url.hostname)
        return Response(
            (ROOT / "app/navigation.js").read_text() if enabled else "",
            media_type="text/javascript", headers={"Cache-Control": "no-store"},
        )

    @app.get("/agents")
    async def agents(request: Request):
        if "agents" not in settings.features(request.url.hostname):
            raise HTTPException(404)
        return templates.TemplateResponse(
            request, "agents.html", {"mcp_base": mcp.base(request) if mcp.available(request) else None},
            headers={"Cache-Control": "no-store"},
        )

    app.include_router(stencils_router)

    class Portfolio(StaticFiles):
        async def get_response(self, path, scope):
            response = await super().get_response(path, scope)
            if scope["path"] in {"/", "/index.html"} and mcp.available(Request(scope)):
                response.headers["Link"] = (
                    '</.well-known/ai-catalog.json>; rel="ai-catalog"; type="application/ai-catalog+json", '
                    '</agents>; rel="help"'
                )
            return response

    app.mount("/", Portfolio(directory=ROOT / "portfolio", html=True))
    return app
