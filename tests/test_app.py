import re
from decimal import Decimal

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.datastructures import UploadFile

from app.config import Settings
from app.main import create_app
from app.quotes import MAX_MODEL, PreviewEngine, Quote

HOSTS = ["superfluid.systems", "hyperfluid.systems"]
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


@pytest.mark.parametrize("mode", [None, "proxy"])
def test_engine_integration(mode):
    class FixtureEngine:
        materials = (PRINT["material"],)

        async def submit(self, model, material, quantity):
            self.stream = model
            assert model.read() == MODEL["model"][1]
            assert material == PRINT["material"] and quantity == 2
            return Quote("TEST", Decimal("1.23"), "USD")

    engine = FixtureEngine()
    with TestClient(create_app(Settings(quote_mode=mode), engine=engine)) as client:
        assert "File-size demo" not in client.get("/printing").text
        assert "1.23 USD" in client.post("/printing", data=PRINT, files=MODEL).text
        assert engine.stream.closed


@pytest.fixture
def closed_uploads(monkeypatch):
    streams = []
    original = UploadFile.close

    async def track_close(upload):
        streams.append(upload.file)
        await original(upload)

    monkeypatch.setattr(UploadFile, "close", track_close)
    yield
    assert streams and all(stream.closed for stream in streams)


@pytest.mark.parametrize("size,material,quantity,expected", [
    (1, "PLA", 1, "7.10"),
    (65536, "PLA", 2, "9.45"),
    (65537, "PLA", 2, "9.65"),
    (MAX_MODEL, "PETG", 3, "61.75"),
    (1, "PETG", 9999, "31001.65"),
])
def test_proxy_estimates(monkeypatch, closed_uploads, size, material, quantity, expected):
    monkeypatch.setenv("QUOTE_MODE", "proxy")
    references = set()
    with TestClient(create_app()) as client:
        for host in HOSTS:
            url = f"https://{host}/printing"
            page = client.get(url).text
            assert "PLA" in page and "PETG" in page and "Development mock" not in page
            response = client.post(
                url, data={"quantity": str(quantity), "material": material},
                files={"model": ("private.STL", b"x" * size)},
            )
            assert response.status_code == 200
            for content in (page, response.text):
                assert "File-size demo" in content
                assert "no geometry analysis, binding offer, job, order or payment" in content
            assert "private.STL" not in response.text
            assert f"Estimated total: {expected} USD" in response.text
            references.add(re.search(r"Demo estimate · ([0-9a-f]{24})", response.text)[1])
    assert len(references) == 2


@pytest.mark.parametrize("name,size,changes,status", [
    ("empty.stl", 0, {}, 413),
    ("big.stl", MAX_MODEL + 1, {}, 413),
    ("bad.stl.zip", 1, {}, 422),
    ("sample.stl", 1, {"material": "ABS"}, 422),
    ("sample.stl", 1, {"quantity": "0"}, 422),
    ("sample.stl", 1, {"quantity": "1.5"}, 422),
    ("sample.stl", 1, {"quantity": "10000"}, 422),
])
def test_proxy_validation(closed_uploads, name, size, changes, status):
    with TestClient(create_app(Settings(quote_mode="proxy"))) as client:
        data = {"material": "PLA", "quantity": "1"} | changes
        assert client.post("/printing", files={"model": (name, b"x" * size)}, data=data).status_code == status


def test_proxy_development():
    with TestClient(create_app(Settings(app_env="development", quote_mode="proxy"))) as client:
        data = {"material": "PLA", "quantity": "1"}
        assert "7.10 USD" in client.post("/printing", files=MODEL, data=data).text
        assert client.post("/printing", data=data).status_code == 422
        files = [("model", MODEL["model"])] * 2
        assert client.post("/printing", files=files, data=data).status_code == 400


def test_engine_timeout(closed_uploads):
    class SlowEngine:
        materials = ("PLA",)

        async def submit(self, model, material, quantity):
            raise TimeoutError

    with TestClient(create_app(engine=SlowEngine())) as client:
        data = {"material": "PLA", "quantity": "1"}
        assert client.post("/printing", files=MODEL, data=data).status_code == 504


def test_service_navigation():
    with TestClient(create_app(), base_url="https://hyperfluid.systems") as client:
        for path in ("/studio.css", "/symbol.svg", "/flow.js"):
            assert client.get(path).status_code == 200
        assert "/agents.json" in client.get("/llms.txt").text
        manifest = client.get("/agents.json").json()
        assert [page["url"] for page in manifest["pages"]] == ["/consulting", "/printing"]
        script = client.get("/navigation.js")
        assert "open_service" in script.text and "no-store" in script.headers["cache-control"]
        assert not client.get("https://superfluid.systems/navigation.js").content
        assert client.get("https://superfluid.systems/agents.json").status_code == 404

    with TestClient(create_app(Settings(enable_agents=False)), base_url="https://hyperfluid.systems") as client:
        assert client.get("/agents.json").status_code == 404
        assert not client.get("/navigation.js").content
        assert "/agents.json" not in client.get("/llms.txt").text


@pytest.mark.parametrize("host", HOSTS)
def test_staturstics(client, host):
    url = f"https://{host}"
    assert 'href="/staturstics/"' in client.get(url + "/").text
    page = client.get(url + "/staturstics/")
    assert page.status_code == 200
    assert "Staturstics" in page.text and re.search(r'src="app\.js\?v=[\w-]+"', page.text)
    assert all(f'id="{control}"' in page.text for control in
               ("mode", "aspect-range", "height-range", "binomial-results", "grid-run", "download-stl",
                "export-note", "export-status", "basins", "reset-geometry", "pilot-geometry",
                "tally", "count-fields", "saved-shapes", "export-csv",
                "fit-run", "fit-level", "fit-stop", "fit-progress", "fit-result"))
    assert "1 : 4 : 6 : 4 : 1" in page.text
    assert 'id="face-chart" class="chart" hidden' in page.text
    redirect = client.get(url + "/statistics/")
    assert redirect.status_code == 200 and "../staturstics/" in redirect.text
    for path in ("style.css", "app.js", "worker.js", "sim-core.js",
                 "comparison.js", "experiments.js", "basins.js", "optimizer.js",
                 "data/crossings.json", "data/sweep_results.csv",
                 "data/sensitivity_aspect0.62.csv", "vendor/mujoco/mujoco.js"):
        assert client.get(url + "/staturstics/" + path).status_code == 200
    wasm = client.get(url + "/staturstics/vendor/mujoco/mujoco.wasm",
                      headers={"Range": "bytes=0-3"})
    assert wasm.status_code == 206
    assert wasm.headers["content-type"].split(";")[0] == "application/wasm"
    assert wasm.content == b"\x00asm"
