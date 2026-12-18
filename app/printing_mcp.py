"""Read-only Streamable HTTP interface to the public file-size demonstration."""

import json
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from secrets import token_hex

from fastapi import HTTPException, Request
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import BaseModel, ConfigDict, Field

from .config import Settings
from .quotes import MAX_MODEL, ProxyEngine

MANIFEST = json.loads((Path(__file__).resolve().parents[1] / "registry/server.json").read_text())
CARD_SCHEMA = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
CARD_TYPE = "application/mcp-server-card+json"
CATALOG_TYPE = "application/ai-catalog+json"
LOG = logging.getLogger("uvicorn.error")


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class EstimateInput(Contract):
    file_size_bytes: int = Field(ge=1, le=MAX_MODEL, description="Size of one STL in bytes. No file or URL.")
    material: str = Field(json_schema_extra={"enum": list(ProxyEngine.materials)})
    quantity: int = Field(ge=1, le=9999)


class Requirements(Contract):
    file_format: str
    max_file_bytes: int
    materials: list[str]
    quantity_min: int
    quantity_max: int
    pricing: str
    call_id: str


class Estimate(EstimateInput):
    total_cents: int
    currency: str
    status: str
    call_id: str


def tool(name, description, inputs, outputs):
    return types.Tool(
        name=name, description=description,
        inputSchema=inputs.model_json_schema(), outputSchema=outputs.model_json_schema(),
        annotations=types.ToolAnnotations(
            readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False,
        ),
    )


TOOLS = [
    tool("get_printing_requirements",
         "Check Hyperfluid 3D printing materials, STL size and quantity limits before estimating.",
         Contract, Requirements),
    tool("estimate_print_cost",
         "Estimate a Hyperfluid 3D print in USD cents from STL bytes, material and quantity. "
         "Demo only. No upload, order or binding quote.", EstimateInput, Estimate),
]


def server_card(base):
    return {**MANIFEST, "$schema": CARD_SCHEMA, "websiteUrl": base + "/agents",
            "remotes": [{"type": "streamable-http", "url": base + "/mcp"}]}


def catalog(base):
    return {"specVersion": "0.9", "entries": [{
        "identifier": "urn:air:hyperfluid.systems:server/printing",
        "displayName": MANIFEST["title"],
        "description": MANIFEST["description"],
        "type": CARD_TYPE, "url": base + "/mcp/server-card",
        "representativeQueries": [
            "Which STL sizes and materials does Hyperfluid support?",
            "Estimate the cost of printing two PLA parts using the size of my STL file.",
        ],
    }]}


def build_manager(settings: Settings):
    server = Server(MANIFEST["name"], version=MANIFEST["version"], website_url=MANIFEST["websiteUrl"])

    @server.list_tools()
    async def tools(request: types.ListToolsRequest) -> types.ListToolsResult:
        if request is not None:  # SDK cache refresh also invokes this handler.
            LOG.info("hyperfluid_mcp event=list_tools")
        return types.ListToolsResult(tools=TOOLS)

    @server.call_tool(validate_input=False)
    async def call(name, arguments):
        # Strict validation prevents coercion and keeps user input out of error messages.
        call_id = token_hex(12)
        try:
            if name == "get_printing_requirements":
                Contract.model_validate(arguments)
                result = Requirements(
                    call_id=call_id, file_format="STL", max_file_bytes=MAX_MODEL, materials=list(ProxyEngine.materials),
                    quantity_min=1, quantity_max=9999,
                    pricing="File-size demonstration only. No orders or file uploads via MCP.",
                )
            elif name == "estimate_print_cost":
                data = EstimateInput.model_validate(arguments)
                if data.material not in ProxyEngine.materials:
                    raise ValueError
                result = Estimate(**data.model_dump(), call_id=call_id, currency="USD", status="demo_estimate",
                                  total_cents=ProxyEngine.estimate_cents(**data.model_dump()))
            else:
                raise ValueError
        except ValueError:
            LOG.info("hyperfluid_mcp event=rejected")
            raise ValueError("Check tool name and required inputs using tools/list.") from None
        LOG.info("hyperfluid_mcp event=success tool=%s call_id=%s", name, call_id)
        return result.model_dump()

    hosts = ["hyperfluid.systems", "www.hyperfluid.systems"]
    origins = ["https://" + host for host in hosts]
    if settings.development:
        hosts.extend(["hyperfluid.localhost", "hyperfluid.localhost:*"])
        origins.extend(["http://hyperfluid.localhost", "http://hyperfluid.localhost:*"])
    return StreamableHTTPSessionManager(
        app=server, stateless=True, json_response=True, max_request_body_size=16384,
        security_settings=TransportSecuritySettings(allowed_hosts=hosts, allowed_origins=origins),
    )


class PrintingMCP:
    def __init__(self, settings, engine, limiter):
        self.settings = settings
        self.enabled = settings.enable_mcp and settings.enable_agents and isinstance(engine, ProxyEngine)
        self.limiter = limiter

    def available(self, request):
        return self.enabled and "agents" in self.settings.features(request.url.hostname)

    def base(self, request):
        if not self.available(request):
            raise HTTPException(404)
        if self.settings.development and request.url.hostname == "hyperfluid.localhost":
            port = request.url.port
            return "http://hyperfluid.localhost" + (f":{port}" if port else "")
        return "https://hyperfluid.systems"

    @asynccontextmanager
    async def lifespan(self, app):
        if not self.enabled:
            yield
            return
        self.manager = build_manager(self.settings)
        async with self.manager.run():
            yield

    async def __call__(self, scope, receive, send):
        request = Request(scope, receive)
        if not self.available(request):
            raise HTTPException(404)
        if request.method != "POST":
            raise HTTPException(405, headers={"Allow": "POST"})
        self.limiter.check(request, 16384)
        await self.manager.handle_request(scope, receive, send)
