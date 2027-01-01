from collections import Counter
from struct import iter_unpack, unpack_from
from xml.etree.ElementTree import fromstring

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.stencils import Design, PATTERNS, build, router, stl, svg


@pytest.mark.parametrize("pattern", PATTERNS)
@pytest.mark.parametrize("options", [
    {},
    dict(size=50, diameter=55, margin=4, angle=147, count=12, handle=0),
    dict(size=94, diameter=200, margin=20, angle=-60, count=5, handle=60),
])
def test_mesh(pattern, options):
    d = Design(pattern=pattern, **options)
    plate, holes = build(d)
    assert plate.is_valid and plate.geom_type == "Polygon"
    width = d.diameter+2*d.margin+d.handle
    assert float(fromstring(svg(plate)).get("width")[:-2]) == pytest.approx(width)
    mesh = stl(plate, d.thickness)
    assert len(mesh) == 84+50*unpack_from("<I", mesh, 80)[0]
    edges = Counter()
    volume = 0
    for t in iter_unpack("<12fH", mesh[84:]):
        a, b, c = t[3:6], t[6:9], t[9:12]
        edges.update([(a, b), (b, c), (c, a)])
        volume += (a[0]*(b[1]*c[2]-b[2]*c[1]) + a[1]*(b[2]*c[0]-b[0]*c[2])
                   + a[2]*(b[0]*c[1]-b[1]*c[0]))/6
    assert all(a != b and edges[b, a] == 1 for a, b in edges)
    assert volume == pytest.approx(plate.area*d.thickness, rel=1e-5)


def test_routes():
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app, base_url="https://hyperfluid.systems")
    assert client.get("/stencils").status_code == 200
    for ext in ("stl", "svg", "preview"):
        assert client.get("/stencils/"+ext).status_code == 200
        assert client.get("https://superfluid.systems/stencils/"+ext).status_code == 404
    assert client.get("https://superfluid.systems/stencils").status_code == 404
    assert client.get("/stencils/stl?diameter=-1").status_code == 422
    assert client.get("/stencils/svg?pattern=bad").status_code == 422


def test_optional_tree_star():
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app, base_url="https://hyperfluid.systems")
    for kind in ("preview", "svg", "stl"):
        url = f"/stencils/{kind}?pattern=Tree"
        default = client.get(url)
        plain = client.get(url+"&show_star=false")
        assert default.status_code == plain.status_code == 200
        assert default.content == client.get(url+"&show_star=true").content
        assert default.content != plain.content
    for diameter, angle in [(55, 0), (200, 137)]:
        opts = dict(pattern="Tree", diameter=diameter, angle=angle)
        _, topped = build(Design(**opts))
        _, plain = build(Design(**opts, show_star=False))
        assert len(topped.geoms) == 2
        assert plain.equals(max(topped.geoms, key=lambda part: part.area))
