from decimal import Decimal

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.quotes import MAX_MODEL, PreviewEngine, Quote

INQUIRY = {"name": "Ada", "email": "ada@example.org", "description": "Review a design"}
PRINT = {"quantity": "2", "material": "Sample material A"}
MODEL = {"model": ("sample.stl", b"solid test\nendsolid test")}


@pytest.fixture(autouse=True)
def isolate(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    for name in Settings.model_fields:
        monkeypatch.delenv(name.upper(), raising=False)

    async def offline(*args, **kwargs):
        pytest.fail("Unexpected email request")

    monkeypatch.setattr(httpx.AsyncClient, "post", offline)


@pytest.fixture
def client():
    with TestClient(create_app(Settings(app_env="development"))) as browser:
        yield browser


def test_portfolio(client):
    assert client.get("/healthz").json() == {"status": "ok"}
    home = client.get("/").text
    assert home == client.get("/index.html").text
    for link in ("/consulting", "/printing", "dots.superfluid.systems", "phded.superfluid.systems", "youtube.com"):
        assert link in home
    for path in ("/dots/", "/phded/", "/knowledge-graphs/knowledge-graphs.html",
                 "/knowledge-graphs/embedded_graph.html", "/knowledge-graphs/undirected_graph.html",
                 "/thesis/thesis_doc.html", "/public/", "/public/nuclear_physics.html",
                 "/template/template.html", "/template%20copy/template.html"):
        assert client.head(path).status_code == 200
    assert client.get("/public/main.pdf", headers={"Range": "bytes=0-3"}).content == b"%PDF"
    for path in ("/.env", "/app/main.py", "/.git/config", "/openapi.json", "/uv.lock"):
        assert client.get(path).status_code == 404


@pytest.mark.parametrize("host,expected", [
    ("superfluid.systems", 404), ("superfluid.localhost:8000", 404),
    ("hyperfluid.systems.invalid", 404), ("hyperfluid.localhost:8000", 200),
    ("hyperfluid.systems", 200), ("www.hyperfluid.systems", 200),
])
def test_domains(client, host, expected):
    headers = {"Host": host, "User-Agent": "bot", "X-Forwarded-Host": "hyperfluid.systems"}
    for path in ("/llms.txt", "/agents"):
        assert client.get(path, headers=headers).status_code == expected
    for path in ("/", "/consulting", "/printing"):
        assert client.get(path, headers=headers).content == client.get(path).content


def test_feature_switches():
    with TestClient(create_app(Settings(enable_agents=False)), base_url="https://hyperfluid.systems") as client:
        assert client.get("/agents").status_code == 404
        assert "/agents" not in client.get("/llms.txt").text
    with TestClient(create_app(Settings(enable_llms=False)), base_url="https://hyperfluid.systems") as client:
        assert client.get("/llms.txt").status_code == 404
        assert client.get("/agents").status_code == 200


def test_inquiry(client):
    assert "Validation passed" in client.post("/consulting", data=INQUIRY).text
    for invalid in ({"website": "spam"}, {"name": " "}, {"email": "bad"}, {"description": "short"}):
        assert client.post("/consulting", data=INQUIRY | invalid).status_code == 422
    assert client.post("/consulting", data=INQUIRY).status_code == 429


def test_form_limits(client):
    assert client.post("/consulting", content=b"x" * 65537).status_code == 413
    assert client.post("/consulting", data=INQUIRY, headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
    assert client.post("/printing", files={"model": ("sample.stl", b"x" * (MAX_MODEL + 1))}, data=PRINT).status_code == 413


@pytest.mark.parametrize("status,expected", [(200, 303), (403, 503)])
def test_resend(monkeypatch, status, expected):
    async def send(self, url, headers, json):
        assert url == "https://api.resend.com/emails"
        assert json["reply_to"] == INQUIRY["email"]
        assert json["to"] == ["owner@example.org"]
        return httpx.Response(status)

    monkeypatch.setattr(httpx.AsyncClient, "post", send)
    settings = Settings(resend_api_key="fake", mail_from="sender@example.org", mail_to="owner@example.org")
    with TestClient(create_app(settings)) as client:
        assert client.post("/consulting", data=INQUIRY, follow_redirects=False).status_code == expected


def test_production_defaults():
    with TestClient(create_app()) as client:
        assert client.get("http://hyperfluid.localhost/agents").status_code == 404
        assert client.post("/consulting", data=INQUIRY).status_code == 503
        assert "not yet available" in client.get("/printing").text
        assert client.post("/printing", data=PRINT, files=MODEL).status_code == 503
    with pytest.raises(ValueError):
        create_app(engine=PreviewEngine())


def test_preview(client):
    assert "MOCK-ONLY" in client.post("/printing", data=PRINT, files=MODEL).text
    for invalid in ({"quantity": "0"}, {"quantity": "10000"}, {"material": "unknown"}):
        assert client.post("/printing", data=PRINT | invalid, files=MODEL).status_code == 422
    assert client.post("/printing", data=PRINT, files={"model": ("bad.zip", b"bad")}).status_code == 422


def test_engine_integration():
    class FixtureEngine:
        materials = (PRINT["material"],)

        async def submit(self, model, material, quantity):
            self.stream = model
            assert model.read() == MODEL["model"][1]
            assert material == PRINT["material"] and quantity == 2
            return Quote("TEST", Decimal("1.23"), "USD")

    engine = FixtureEngine()
    with TestClient(create_app(engine=engine)) as client:
        assert "1.23 USD" in client.post("/printing", data=PRINT, files=MODEL).text
        assert engine.stream.closed
