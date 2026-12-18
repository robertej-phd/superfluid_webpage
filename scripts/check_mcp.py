"""Probe a disposable loopback server by default, or use --live for the public site."""
import argparse
import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import socket
from urllib.parse import quote

import httpx
import uvicorn
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

MANIFEST = json.loads((Path(__file__).resolve().parents[1] / "registry/server.json").read_text())


def require(condition, detail):
    if not condition:
        raise RuntimeError(detail)


@asynccontextmanager
async def target(live):
    if live:
        yield "https://hyperfluid.systems", "https://superfluid.systems", None
        return
    from app.config import Settings
    from app.main import create_app

    settings = Settings(_env_file=None, app_env="development", quote_mode="proxy",
                        enable_mcp=True, enable_agents=True, enable_llms=True)
    config = uvicorn.Config(create_app(settings), access_log=False, log_level="warning")
    server = uvicorn.Server(config)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("Local startup failed")
                    await asyncio.sleep(0.01)
            yield (f"http://hyperfluid.localhost:{port}", f"http://superfluid.localhost:{port}",
                   f"http://127.0.0.1:{port}")
        finally:
            server.should_exit = True
            await task


async def probe(base, control, loopback, repeat):
    def client(origin):
        return httpx.AsyncClient(base_url=loopback or origin, timeout=20, trust_env=not loopback,
                                 headers={"Host": httpx.URL(origin).netloc.decode()} if loopback else {})

    async with client(control) as other:
        for path in ["/.well-known/ai-catalog.json", "/.well-known/ard.json", "/mcp/server-card", "/mcp"]:
            require((await other.get(path)).status_code == 404, f"Unexpected control response on {path}")
        require((await other.post("/mcp", json={})).status_code == 404, "Control has MCP")
        require("ai-catalog" not in (await other.get("/")).headers.get("Link", ""), "Control link leaked")
    async with client(base) as http:
        home = (await http.get("/")).raise_for_status()
        require('</.well-known/ai-catalog.json>; rel="ai-catalog"' in home.headers.get("Link", ""),
                "Missing homepage catalog link")
        catalog = (await http.get("/.well-known/ai-catalog.json")).raise_for_status().json()
        require((await http.get("/.well-known/ard.json")).raise_for_status().json() == catalog,
                "Catalogs disagree")
        entry, = catalog["entries"]
        require(entry["url"] == base + "/mcp/server-card", "Unexpected card URL")
        card = (await http.get("/mcp/server-card")).raise_for_status().json()
        expected = [{**MANIFEST["remotes"][0], "url": base + "/mcp"}] if loopback else MANIFEST["remotes"]
        require(card["name"] == MANIFEST["name"] and card["version"] == MANIFEST["version"] and
                card["remotes"] == expected and expected[0]["url"] == base + "/mcp", "Server card mismatch")
        for path in ["/agents", "/agents.json", "/llms.txt"]:
            require("/mcp/server-card" in (await http.get(path)).raise_for_status().text, f"Missing link on {path}")
        # Do not follow arbitrary URLs or redirects discovered in a document.
        url = (loopback or base) + "/mcp"
        receipts = set()
        for _ in range(repeat):
            async with streamable_http_client(url, http_client=http) as (read, write, _):
                async with ClientSession(read, write) as session:
                    info = await session.initialize()
                    require((info.serverInfo.name, info.serverInfo.version) == (card["name"], card["version"]),
                            "Runtime identity differs from the server card")
                    tools = (await session.list_tools()).tools
                    require({t.name for t in tools} == {"get_printing_requirements", "estimate_print_cost"}
                            and all(t.annotations.readOnlyHint for t in tools), "Unexpected tools")

                    async def call(name, params):
                        result = await session.call_tool(name, params)
                        require(not result.isError and result.structuredContent, f"Invocation failed for {name}")
                        data = result.structuredContent
                        require(data["call_id"] not in receipts, "Repeated call receipt")
                        receipts.add(data["call_id"])
                        return data

                    policy = await call("get_printing_requirements", {})
                    require(policy["materials"] == ["PLA", "PETG"] and policy["max_file_bytes"] == 10485760,
                            "Wrong requirements")
                    for size, material, cents in [(65536, "PLA", 945), (65537, "PLA", 965), (65536, "PETG", 1095)]:
                        args = {"file_size_bytes": size, "material": material, "quantity": 2}
                        price = await call("estimate_print_cost", args)
                        require(price["total_cents"] == cents and price["status"] == "demo_estimate"
                                and price["currency"] == "USD", "Wrong price")
                    invalid = await session.call_tool("estimate_print_cost", {**args, "quantity": 0})
                    require(invalid.isError, "Accepted quantity zero")
        return {"target": base, "catalog": "pass", "control": "pass", "protocol": info.protocolVersion,
                "sessions": repeat, "successful_calls": len(receipts), "invalid_calls_rejected": repeat}


async def run(args):
    async with target(args.live) as inputs:
        results = await probe(*inputs, args.repeat)
    if args.registry:
        name = quote(MANIFEST["name"], safe="")
        url = f"https://registry.modelcontextprotocol.io/v0.1/servers/{name}/versions/latest"
        async with httpx.AsyncClient(timeout=15) as client:
            result = (await client.get(url)).raise_for_status().json()
        require(all(result["server"].get(key) == MANIFEST[key] for key in ("name", "version", "remotes")),
                "Registry identity, version or URL mismatch")
        require(result["_meta"]["io.modelcontextprotocol.registry/official"]["status"] == "active",
                "Registry entry inactive")
        results["registry"] = "pass"
    print(json.dumps(results))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true", help="Check Hyperfluid and its Superfluid control")
    parser.add_argument("--registry", action="store_true", help="Also verify the latest public listing")
    parser.add_argument("--repeat", type=int, default=1, choices=range(1, 11))
    args = parser.parse_args()
    if args.registry and not args.live:
        parser.error("--registry requires --live")
    asyncio.run(asyncio.wait_for(run(args), timeout=120))
