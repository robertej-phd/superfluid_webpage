"""Powder stencil geometry in millimetres. All model coordinates are Y-up."""
from functools import lru_cache
from math import cos, sin, pi, hypot
from pathlib import Path
from struct import pack

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field
from shapely import Point, Polygon, LineString, constrained_delaunay_triangles, union_all
from shapely.affinity import rotate, scale, translate
from shapely.geometry.polygon import orient

PATTERNS = ("Fern", "Daisy", "Heart", "Sun", "Stars", "Paw", "Waves", "Orbit",
            "Tree", "Cat", "Snowflake", "Moon")


def oval(x, y, w, h, angle=0):
    disk = Point(0, 0).buffer(1, quad_segs=24)
    return translate(rotate(scale(disk, w, h), angle), x, y)


def motif(name, count, show_star=True):
    def radial(shape):
        return [rotate(shape, i * 360 / count, origin=(0, 0)) for i in range(count)]

    def star(x, y, r):
        return Polygon([(x + sin(i*pi/4)*r*k, y + cos(i*pi/4)*r*k)
                        for i, k in enumerate([1, .32]*4)])

    if name == "Fern":
        parts = [LineString([(0, -29), (0, 10)]).buffer(1.3), oval(0, 21, 4, 7)]
        for i, w in enumerate([10, 12, 11, 8]):
            for side in (-1, 1):
                parts.append(oval(side*(5+w*.85), i*11-22, w, 3.0, side*30))
    elif name == "Daisy":
        parts = radial(oval(0, 18, min(7, 39/count-1), 10)) + [oval(0, 0, 4.8, 4.8)]
    elif name == "Heart":
        parts = [Polygon([(16*sin(t)**3, 13*cos(t)-5*cos(2*t)-2*cos(3*t)-cos(4*t))
                          for t in (i*pi/120 for i in range(240))]).buffer(.65)]
    elif name == "Sun":
        parts = radial(LineString([(0, 18), (0, 28)]).buffer(2)) + [oval(0, 0, 13, 13)]
    elif name == "Stars":
        parts = [star(-8, 0, 18), star(11, 14, 9), star(13, -13, 7), star(-23, 16, 5)]
    elif name == "Paw":
        parts = [oval(0, -9, 12, 10)]
        for side in (-1, 1):
            parts += [oval(9*side, -14, 8, 7), oval(7*side, 13, 5, 8, -10*side),
                      oval(19*side, 5, 4.6, 7, -25*side)]
    elif name == "Waves":
        parts = [LineString([(x, 3*sin(x/5)+10*i) for x in range(-23, 24)]).buffer(2.2)
                 for i in (-1, 0, 1)]
    elif name == "Tree":
        # A separate star leaves a solid strip above the treetop.
        right = [(0, 18), (11, 4), (6, 4), (16, -8), (9, -8),
                 (21, -21), (4, -21), (4, -28)]
        tree = Polygon(right + [(-x, y) for x, y in right[:0:-1]])
        topper = Polygon([(r*sin(i*pi/5), 27+r*cos(i*pi/5))
                          for i, r in enumerate([6, 3]*5)])
        parts = [tree.buffer(.55), topper.buffer(.35)]
    elif name == "Cat":
        # Sitting silhouette with a curled tail and two distinct ears.
        head = oval(-6, 12, 11, 9.5)
        ears = Polygon([(-16, 11), (-16, 26), (-6, 18), (4, 26), (4, 11)])
        tail = [(8, -20), (14, -20)] + [
            (14+8*cos(t), -12+8*sin(t)) for t in (i*pi/48 for i in range(-23, 24))]
        parts = [head, ears.buffer(.5), oval(-6, -9, 12, 15),
                 oval(-6, -19, 15, 6), LineString(tail).buffer(2.8)]
    elif name == "Snowflake":
        arm = union_all([LineString([(0, 0), (0, 28)]).buffer(2),
                         LineString([(-7, 22), (0, 15), (7, 22)]).buffer(1.8)])
        parts = [rotate(arm, i*60, origin=(0, 0)) for i in range(6)]
    elif name == "Moon":
        crescent = oval(0, 0, 25, 25).difference(oval(11, 7, 22, 22))
        parts = [crescent.buffer(-.7).buffer(.7), star(10, 6, 10), star(22, 20, 5)]
    elif name == "Orbit":
        # Two breaks per ring support each enclosed band.
        parts = [oval(0, 0, 4, 4)]
        for i, r in enumerate((10, 18, 26)):
            for sign in (-1, 1):
                parts.append(LineString([(sign*r*cos(t), sign*r*sin(t))
                              for t in (.42+j*(pi-.84)/90+i*.85 for j in range(91))]).buffer(2))
    else:
        raise ValueError(name)
    shape = union_all(parts)
    x, y, u, v = shape.bounds
    shape = translate(shape, -(x+u)/2, -(y+v)/2)
    radius = max(hypot(a, b) for a, b in shape.convex_hull.exterior.coords)
    # Keep the tree's position and scale fixed when removing the topper.
    if name == "Tree" and not show_star:
        shape = max(shape.geoms, key=lambda part: part.area)
    return scale(shape, 1/radius, 1/radius, origin=(0, 0))


class Design(BaseModel):
    pattern: str = Field(default="Fern", max_length=10)
    diameter: int = Field(86, ge=55, le=200)
    margin: int = Field(8, ge=4, le=20)
    size: int = Field(76, ge=50, le=94)
    angle: int = Field(0, ge=-180, le=180)
    handle: int = Field(32, ge=0, le=60)
    thickness: float = Field(1.2, ge=.6, le=3)
    count: int = Field(8, ge=5, le=12)
    show_star: bool = True


def build(d):
    if d.pattern not in PATTERNS:
        raise HTTPException(422, "Unknown pattern")
    r = d.diameter/2 + d.margin
    plate = Point(0, 0).buffer(r, quad_segs=90)
    if d.handle:
        end = r+d.handle-10
        plate = plate.union(LineString([(r-12, 0), (end, 0)]).buffer(10, quad_segs=32))
        if d.handle >= 20:
            plate = plate.difference(Point(end, 0).buffer(3.5, quad_segs=20))
    k = d.diameter*d.size/200
    pattern = motif(d.pattern, d.count, d.show_star)
    holes = rotate(scale(pattern, k, k, origin=(0, 0)), -d.angle, origin=(0, 0))
    plate = plate.difference(holes)
    if not isinstance(plate, Polygon) or not plate.is_valid or plate.buffer(-.45).geom_type != "Polygon":
        raise HTTPException(422, "Narrow supports. Increase design size or reduce the count.")
    return orient(plate), holes


def path(shape):
    rings = ([shape.exterior, *shape.interiors] if isinstance(shape, Polygon)
             else [p.exterior for p in shape.geoms])
    return "".join("M"+" ".join(f"{x:.5f},{-y:.5f}" for x, y in ring.coords[:-1])+"Z"
                   for ring in rings)


def svg(plate):
    x, y, u, v = plate.bounds
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{u-x}mm" height="{v-y}mm" '
            f'viewBox="{x} {-v} {u-x} {v-y}"><path d="{path(plate)}" '
            'fill="none" stroke="black" stroke-width="0.05"/></svg>')


def stl(plate, height):
    data = bytearray(84)

    def face(normal, a, b, c):
        data.extend(pack("<12fH", *normal, *a, *b, *c, 0))

    for triangle in constrained_delaunay_triangles(plate).geoms:
        a, b, c = orient(triangle).exterior.coords[:3]
        face((0, 0, 1), (*a, height), (*b, height), (*c, height))
        face((0, 0, -1), (*c, 0), (*b, 0), (*a, 0))
    for ring in [plate.exterior, *plate.interiors]:
        points = list(ring.coords)
        for a, b in zip(points, points[1:]):
            dx, dy = b[0]-a[0], b[1]-a[1]
            length = hypot(dx, dy)
            n = (dy/length, -dx/length, 0)
            face(n, (*a, 0), (*b, 0), (*b, height))
            face(n, (*a, 0), (*b, height), (*a, height))
    data[80:84] = pack("<I", (len(data)-84)//50)
    return bytes(data)


def host_check(request: Request):
    if request.url.hostname not in {"hyperfluid.systems", "www.hyperfluid.systems",
                                    "localhost", "127.0.0.1", "hyperfluid.localhost"}:
        raise HTTPException(404)


router = APIRouter(prefix="/stencils", dependencies=[Depends(host_check)])


@router.get("", response_class=HTMLResponse)
@lru_cache(maxsize=1)
def page():
    html = (Path(__file__).parent/"templates"/"stencils.html").read_text()
    icons = "".join(f'<button data-name="{name}"><svg viewBox="-1.2 -1.2 2.4 2.4">'
                    f'<path d="{path(motif(name, 8))}"/></svg>{name}</button>' for name in PATTERNS)
    return html.replace("<!--icons-->", icons)


@router.get("/{kind}")
def generate(kind: str, d: Design = Depends()):
    if kind not in {"preview", "svg", "stl"}:
        raise HTTPException(404)
    plate, holes = build(d)
    if kind == "preview":
        return {"plate": path(plate), "holes": path(holes)}
    name = f"{d.pattern}-{d.diameter}mm.{kind}"
    return Response(svg(plate) if kind == "svg" else stl(plate, d.thickness),
                    media_type="image/svg+xml" if kind == "svg" else "model/stl",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})
