#!/usr/bin/env python3
"""Generate data/lines/*.json: official bus route geometry for route page.

Sources:
  - Transport Department "Bus Route" (FB_ROUTE_LINE) via CSDI Portal,
    dataset td_rcd_1638844988873_41214. Metadata gives the current fileid;
    the File Geodatabase is downloaded from static.csdi.gov.hk.
    Geometry is the government-published route alignment (EPSG:2326),
    simplified at 10 m, transformed to WGS84 and polyline-encoded
    (precision 5), one encoded string per MultiLineString part so gaps
    between road segments are never bridged with a straight line.
  - Transport Department routes/fares XML (ROUTE_BUS.xml, RSTOP_BUS.xml):
    RSTOP shares the CSDI ROUTE_ID + ROUTE_SEQ key and gives the TD stop
    sequence for each geometry.
  - Operator stop sequences the app actually uses: KMB/LWB bulk
    route-stop API (data.etabus.gov.hk) and data/ctb-nlb.json (own crawl
    of the gov Citybus/NLB APIs; run generate-ctb-nlb-seed.py first).

Matching: ROUTE_SEQ is not bound O/I and route names repeat across
variants, so each app direction (co|route|bound|svc) is matched to TD
variants of the same route name and a compatible company by
longest-common-subsequence score on normalized stop names
(F1 = 2*LCS/(len_app+len_td)). Below MIN_SCORE the direction is left
unmatched and the app falls back to straight stop-to-stop lines rather
than draw a possibly wrong alignment. MTR feeder (K routes, 506) has no
published geometry and always falls back.

Output: data/lines/index.json maps app key -> [bucket, "ROUTE_ID_SEQ"];
data/lines/bucket-NN.json (16 buckets) maps geometry key -> [encoded
segment, ...]. The app fetches the index and one bucket lazily when a
route page map opens.

Requires: pyogrio, shapely, pyproj (pip install pyogrio shapely pyproj).
Optional cache for iteration: ROUTE_LINES_CACHE=/tmp/route-lines-cache
(files fgdb.zip, ROUTE_BUS.xml, RSTOP_BUS.xml, kmb-route.json,
kmb-stop.json, kmb-route-stop.json reused if present).
"""
import collections, hashlib, json, os, re, shutil, sys, tempfile
import urllib.request, zipfile
import xml.etree.ElementTree as ET
from datetime import date

try:
    import pyogrio
    from pyproj import Transformer
    from shapely import from_wkb
except ImportError as e:
    sys.exit(f"missing dependency ({e.name}): pip install pyogrio shapely pyproj")

DATASET = "td_rcd_1638844988873_41214"
META_URL = f"https://portal.csdi.gov.hk/geoportal/rest/metadata/item/{DATASET}"
TD_BASE = "https://static.data.gov.hk/td/routes-fares-xml/"
KMB_API = "https://data.etabus.gov.hk/v1/transport/kmb"
HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(HERE, "..", "data", "lines")
CTB_NLB_SEED = os.path.join(HERE, "..", "data", "ctb-nlb.json")
MTR_SEED = os.path.join(HERE, "..", "data", "mtr-bus.json")
BUCKETS = 16
SIMPLIFY_M = 10.0
MIN_SCORE = 0.70
# Fail instead of writing a broken seed if matching collapses (e.g. a
# source changed shape). Research baseline is well above this.
MIN_MATCHED = 1200

def fetch_bytes(url, cache_name=None):
    cache = os.environ.get("ROUTE_LINES_CACHE")
    path = os.path.join(cache, cache_name) if cache and cache_name else None
    if path and os.path.exists(path):
        return open(path, "rb").read()
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=300) as r:
        data = r.read()
    if path:
        os.makedirs(cache, exist_ok=True)
        open(path, "wb").write(data)
    return data

def fetch_json(url, cache_name):
    return json.loads(fetch_bytes(url, cache_name))

def td_rows(name):
    data = fetch_bytes(TD_BASE + name, name)
    root = ET.fromstring(data)
    for el in root:
        yield {c.tag: c.text for c in el}

def normalize(name, side=None):
    """Make TD and operator stop names comparable (as in
    generate-ctb-fares.py). Joint-route TD names are
    'KMB name/<br>CTB name': side='first'/'last' picks that operator's
    name; default takes the last part."""
    s = (name or "").strip()
    if "/" in s:
        parts = s.split("/")
        s = parts[0] if side == "first" else parts[-1]
    s = re.sub(r"<[^>]+>", "", s)
    s = s.split(",")[0].split("，")[0]
    s = re.sub(r"[\s()（）·・\-—]", "", s)
    for suffix in ("巴士總站", "總站", "巴士站"):
        if s.endswith(suffix) and len(s) > len(suffix):
            s = s[:-len(suffix)]
    return s

def lcs_len(a, b):
    if len(a) < len(b):
        a, b = b, a
    prev = [0] * (len(b) + 1)
    for x in a:
        cur = [0]
        for j, y in enumerate(b, 1):
            cur.append(prev[j - 1] + 1 if x and x == y
                       else max(prev[j], cur[-1]))
        prev = cur
    return prev[-1]

def score(a, b):
    if not a or not b:
        return 0.0
    return 2 * lcs_len(a, b) / (len(a) + len(b))

def encode_polyline(pts, precision=5):
    """pts: [(lat, lon), ...] -> encoded polyline string."""
    factor = 10 ** precision
    out, plat, plon = [], 0, 0
    for lat, lon in pts:
        for value, prev in ((round(lat * factor), plat),
                            (round(lon * factor), plon)):
            delta = value - prev
            v = (delta << 1) if delta >= 0 else ~(delta << 1)
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        plat, plon = round(lat * factor), round(lon * factor)
    return "".join(out)

def download_geometry():
    """Return {(route_id, route_seq): (company, route_name, geometry)}."""
    meta = fetch_bytes(META_URL, "csdi-meta.json").decode("utf-8", "replace")
    m = re.search(r'"fileid"\s*:\s*"([0-9a-f-]{36})"', meta)
    if not m:
        sys.exit("CSDI metadata: fileid not found")
    url = ("https://static.csdi.gov.hk/csdi-webpage/download/"
           + m.group(1).replace("-", "") + "/fgdb")
    print(f"CSDI FGDB: {url}", flush=True)
    data = fetch_bytes(url, "fgdb.zip")
    print(f"FGDB zip: {len(data)} bytes", flush=True)
    tmp = tempfile.mkdtemp(prefix="fb-route-")
    try:
        zpath = os.path.join(tmp, "fgdb.zip")
        open(zpath, "wb").write(data)
        with zipfile.ZipFile(zpath) as z:
            z.extractall(tmp)
        gdb = next((os.path.join(r, d) for r, dirs, _ in os.walk(tmp)
                    for d in dirs if d.endswith(".gdb")), None)
        if not gdb:
            sys.exit("FGDB zip: no .gdb directory")
        meta, _, wkb, fields = pyogrio.raw.read(gdb, layer="FB_ROUTE_LINE")
        cols = {name: fields[i] for i, name in enumerate(meta["fields"])}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    out = {}
    for i in range(len(wkb)):
        out[(int(cols["ROUTE_ID"][i]), int(cols["ROUTE_SEQ"][i]))] = (
            cols["COMPANY_CODE"][i] or "", cols["ROUTE_NAMEE"][i] or "",
            from_wkb(wkb[i]) if wkb[i] else None)
    print(f"CSDI geometries: {len(out)}", flush=True)
    return out

def td_candidates(geometry):
    """TD variants that have geometry, grouped by route name:
    name -> [(route_id, route_seq, company, [raw stop name, ...])]"""
    routes = {}
    for r in td_rows("ROUTE_BUS.xml"):
        routes[r["ROUTE_ID"]] = (r.get("COMPANY_CODE") or "",
                                 r.get("ROUTE_NAMEE") or "")
    raw = {}
    for s in td_rows("RSTOP_BUS.xml"):
        key = (int(s["ROUTE_ID"]), int(s["ROUTE_SEQ"]))
        if key in geometry:
            raw.setdefault(key, {})[int(s["STOP_SEQ"])] = s.get("STOP_NAMEC")
    variants = collections.defaultdict(list)
    for (rid, rseq), stopmap in raw.items():
        company, name = routes.get(str(rid), geometry[(rid, rseq)][:2])
        variants[name].append(
            (rid, rseq, company, [stopmap[q] for q in sorted(stopmap)]))
    print(f"TD variants with geometry+stops: "
          f"{sum(len(v) for v in variants.values())}", flush=True)
    return variants

def app_directions():
    """[(app_key, operator_label, route, [raw stop name, ...]), ...]
    app_key is co|route|bound|svc exactly as the app builds it
    (KMB/LWB co is empty)."""
    out = []
    kmb_routes = fetch_json(KMB_API + "/route/", "kmb-route.json")["data"]
    kmb_stops = {s["stop"]: s["name_tc"] for s in
                 fetch_json(KMB_API + "/stop/", "kmb-stop.json")["data"]}
    seqs = collections.defaultdict(list)
    for x in fetch_json(KMB_API + "/route-stop/",
                        "kmb-route-stop.json")["data"]:
        seqs[(x["route"], x["bound"], x["service_type"])].append(
            (int(x["seq"]), kmb_stops.get(x["stop"], "")))
    for r in kmb_routes:
        key = (r["route"], r["bound"], r["service_type"])
        names = [n for _, n in sorted(seqs.get(key, []))]
        out.append((f"|{r['route']}|{r['bound']}|{r['service_type']}",
                    "KMB/LWB", r["route"], names))
    seed = json.load(open(CTB_NLB_SEED, encoding="utf-8"))
    stops = seed["stops"]
    for r in seed["routes"]:
        names = [(stops.get(f"{r['co']}|{sid}") or [""])[0]
                 for sid in r["stops"]]
        out.append((f"{r['co']}|{r['route']}|{r['bound']}|{r['svc']}",
                    r["co"], r["route"], names))
    return out

COMPATIBLE = {  # app operator -> TD company codes that may serve it
    "KMB/LWB": ("KMB", "LWB"),
    "CTB": ("CTB",),
    "NLB": ("NLB",),
}
SIDE = {"KMB/LWB": "first", "CTB": "last", "NLB": None}

def main():
    geometry = download_geometry()
    variants = td_candidates(geometry)
    directions = app_directions()
    mtr = json.load(open(MTR_SEED, encoding="utf-8"))["routes"]
    print(f"app directions: {len(directions)} + {len(mtr)} MTR feeder "
          f"(no geometry published)", flush=True)

    index, used = {}, {}
    stats = collections.Counter()
    unmatched = []
    for app_key, op, route, names in directions:
        stats[f"{op} total"] += 1
        app_names = [normalize(n) for n in names]
        best = None  # (score, rid, rseq)
        for rid, rseq, company, td_names in variants.get(route, []):
            if not any(c in company for c in COMPATIBLE[op]):
                continue
            s = score(app_names,
                      [normalize(n, SIDE[op]) for n in td_names])
            if best is None or s > best[0]:
                best = (s, rid, rseq)
        if best and best[0] >= MIN_SCORE:
            gkey = f"{best[1]}_{best[2]}"
            bucket = int(hashlib.md5(gkey.encode()).hexdigest(), 16) % BUCKETS
            index[app_key] = [bucket, gkey]
            used[gkey] = (best[1], best[2])
            stats[f"{op} matched"] += 1
        else:
            unmatched.append((app_key, round(best[0], 2) if best else None))
    stats["MTR total"] = len(mtr)
    stats["MTR matched"] = 0
    for op in ("KMB/LWB", "CTB", "NLB", "MTR"):
        print(f"{op}: {stats[f'{op} matched']}/{stats[f'{op} total']} matched")
    total_matched = sum(stats[f"{op} matched"]
                        for op in ("KMB/LWB", "CTB", "NLB"))
    if total_matched < MIN_MATCHED:
        sys.exit(f"only {total_matched} matched (< {MIN_MATCHED}); "
                 f"refusing to write a broken seed")

    # Simplify + transform + encode only the geometries actually used.
    transformer = Transformer.from_crs("EPSG:2326", "EPSG:4326",
                                       always_xy=True)
    buckets = [dict() for _ in range(BUCKETS)]
    points = 0
    for gkey, (rid, rseq) in used.items():
        geom = geometry[(rid, rseq)][2]
        if geom is None or geom.is_empty:
            continue
        geom = geom.simplify(SIMPLIFY_M, preserve_topology=False)
        parts = list(getattr(geom, "geoms", [geom]))
        segments = []
        for part in parts:
            if part.geom_type != "LineString" or len(part.coords) < 2:
                continue
            lons, lats = transformer.transform(*zip(*part.coords))
            pts = list(zip(lats, lons))
            points += len(pts)
            segments.append(encode_polyline(pts))
        if segments:
            bucket = int(hashlib.md5(gkey.encode()).hexdigest(), 16) % BUCKETS
            buckets[bucket][gkey] = segments
    # Drop index entries whose geometry produced no segment.
    index = {k: v for k, v in index.items() if v[1] in buckets[v[0]]}

    os.makedirs(OUT_DIR, exist_ok=True)
    sizes = []
    for i, bucket in enumerate(buckets):
        path = os.path.join(OUT_DIR, f"bucket-{i:02d}.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(bucket, fh, ensure_ascii=False, separators=(",", ":"))
        sizes.append(os.path.getsize(path))
    idx = {"generated": date.today().isoformat(),
           "source": "Transport Department Bus Route (FB_ROUTE_LINE) "
                     "via CSDI Portal",
           "buckets": BUCKETS, "routes": index}
    with open(os.path.join(OUT_DIR, "index.json"), "w", encoding="utf-8") as fh:
        json.dump(idx, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"geometries used: {len(used)}, simplified points: {points}")
    print(f"buckets: {BUCKETS} files, {sum(sizes)} bytes total, "
          f"min {min(sizes)}, max {max(sizes)}")
    print(f"index: {len(index)} directions, "
          f"{os.path.getsize(os.path.join(OUT_DIR, 'index.json'))} bytes")
    print(f"unmatched sample: {unmatched[:10]}")

if __name__ == "__main__":
    sys.exit(main())
