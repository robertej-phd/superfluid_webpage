import asyncio
import re

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.printing_mcp import CARD_TYPE, CATALOG_TYPE, MANIFEST
from app.quotes import MAX_MODEL
from scripts.check_mcp import probe, target

BASE = "https://hyperfluid.systems"
HEADERS = {"Accept": "application/json, text/event-stream"}
PATHS = ["/mcp", "/mcp/server-card", "/.well-known/ard.json", "/.well-known/ai-catalog.json"]
SAMPLE = {"file_size_bytes": 65536, "material": "PLA", "quantity": 2}


@pytest.fixture
def demo():
    with TestClient(create_app(Settings(quote_mode="proxy")), base_url=BASE) as client:
        yield client


def rpc(client, method, params, **headers):
    return client.post("/mcp", headers={**HEADERS, **headers},
                       json={"jsonrpc": "2.0", "method": method, "params": params, "id": 1})


def call(client, name="estimate_print_cost", args=None):
    return rpc(client, "tools/call", {"name": name, "arguments": args or {}}).json()["result"]


def check_disabled(client, base):
    for path in PATHS:
        assert client.get(base + path).status_code == 404
    assert client.post(base + "/mcp", json={}, headers={"X-Forwarded-Host": "hyperfluid.systems"}).status_code == 404
    for path in ("/agents", "/llms.txt", "/agents.json"):
        assert "/mcp" not in client.get(base + path).text
    assert "ai-catalog" not in client.get(base + "/").headers.get("Link", "")


@pytest.mark.parametrize("host", [
    "superfluid.systems", "www.superfluid.systems", "hyperfluid.localhost:8000",
    "hyperfluid.systems.evil.example", "fluid-systems.onrender.com",
])
def test_control_and_unknown_hosts(demo, host):
    check_disabled(demo, "https://" + host)


@pytest.mark.parametrize("config", [
    {"enable_mcp": False}, {"enable_agents": False}, {"quote_mode": None},
    {"quote_mode": None, "app_env": "development"},
])
def test_endpoint_and_advertising_disabled_together(config):
    settings = Settings(**{"quote_mode": "proxy", **config})
    with TestClient(create_app(settings), base_url=BASE) as client:
        check_disabled(client, BASE)


def test_discovery(demo):
    assert demo.get("/").content == demo.get("https://superfluid.systems/").content
    assert 'rel="ai-catalog"' in demo.get("/").headers["Link"]
    catalog = demo.get("/.well-known/ard.json")
    assert catalog.headers["content-type"] == CATALOG_TYPE
    assert catalog.json() == demo.get("/.well-known/ai-catalog.json").json()
    entry, = catalog.json()["entries"]
    assert entry["type"] == CARD_TYPE and entry["url"] == BASE + "/mcp/server-card"
    card = demo.get(entry["url"])
    assert card.headers["content-type"] == CARD_TYPE
    assert demo.get("https://www.hyperfluid.systems/mcp/server-card").json() == card.json()
    assert card.json()["remotes"] == MANIFEST["remotes"] == [{"type": "streamable-http", "url": BASE + "/mcp"}]
    for path in ("/agents", "/llms.txt", "/agents.json"):
        assert "/mcp/server-card" in demo.get(path).text


def test_safe_transport(demo):
    assert demo.get("/mcp").status_code == demo.delete("/mcp").status_code == 405
    assert rpc(demo, "tools/list", {}, Origin="https://untrusted.example").status_code == 403
    assert demo.post("/mcp", content=b"x"*16385).status_code == 413
    assert rpc(demo, "tools/list", {}, Origin=BASE).status_code == 200
    assert rpc(demo, "tools/list", {}, Host="hyperfluid.systems:8100").status_code == 421
    assert demo.post("/mcp", headers={"content-type": "text/plain"}, content="{}").status_code == 400


def test_throttle_is_separate_from_forms(demo):
    for i in range(120):
        assert demo.post("/mcp", content=b"x"*16385).status_code == 413
    assert demo.post("/mcp", json={}).status_code == 429
    assert demo.post("/printing", data={"material": "PLA", "quantity": "1"},
                     files={"model": ("sample.stl", b"stl")}).status_code == 200


@pytest.mark.parametrize("changes", [
    {"file_size_bytes": 0}, {"file_size_bytes": MAX_MODEL+1}, {"quantity": True},
    {"quantity": 1.2}, {"quantity": 0}, {"quantity": "2"}, {"quantity": 10000},
    {"material": "unsupported"}, {"file": "unused"}, {"email": "dummy@example.com"},
])
def test_bad_inputs(demo, changes):
    result = call(demo, args={**SAMPLE, **changes})
    assert result["isError"] and not result.get("structuredContent")
    assert "dummy@example.com" not in str(result)


def test_no_writes_or_data_collection(demo):
    assert call(demo, "place_order")["isError"]
    assert call(demo, "get_printing_requirements", {"file": "sample.stl"})["isError"]
    assert call(demo)["isError"]
    tools = rpc(demo, "tools/list", {}).json()["result"]["tools"]
    assert len(tools) == 2
    for tool in tools:
        assert tool["annotations"]["readOnlyHint"] and not tool["annotations"]["openWorldHint"]
        assert not tool["inputSchema"]["additionalProperties"]


def test_price_matches_form_and_receipt(demo, caplog):
    caplog.set_level("INFO", logger="uvicorn.error")
    for size, material, qty, expected in [(1, "PLA", 1, 710), (65537, "PETG", 2, 1115)]:
        result = call(demo, args=dict(file_size_bytes=size, material=material, quantity=qty))["structuredContent"]
        assert result["total_cents"] == expected and result["currency"] == "USD"
        assert re.fullmatch("[0-9a-f]{24}", result["call_id"])
        assert "tool=estimate_print_cost call_id=" + result["call_id"] in caplog.text
        web = demo.post("/printing", data={"material": material, "quantity": str(qty)},
                        files={"model": ("sample.stl", b"x"*size)})
        assert f"{expected/100:.2f}" in web.text
    assert call(demo, args={"file_size_bytes": MAX_MODEL, "quantity": 9999, "material": "PLA"})["isError"] is False


def test_real_client():
    async def run():
        async with target(False) as inputs:
            report = await probe(*inputs, repeat=2)
            assert report["successful_calls"] == 8 and report["invalid_calls_rejected"] == 2
    asyncio.run(run())
