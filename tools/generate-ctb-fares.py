#!/usr/bin/env python3
"""Generate data/ctb-fares.json: Citybus boarding fare per stop.

Sources:
  - Transport Department "Routes and fares of public transport (XML)"
    on DATA.GOV.HK (updated twice a month) for fares:
      https://static.data.gov.hk/td/routes-fares-xml/ROUTE_BUS.xml
      https://static.data.gov.hk/td/routes-fares-xml/RSTOP_BUS.xml
      https://static.data.gov.hk/td/routes-fares-xml/FARE_BUS.xml
  - data/ctb-nlb.json (own crawl of the gov Citybus API) for the target
    stop sequences the app actually uses. Run generate-ctb-nlb-seed.py
    before this script so the sequences are fresh.

The Citybus open ETA API has no fares, so this seed fills the gap.
Fare stored per stop = section fare from that stop to the terminus
(same convention as the KMB seed). Output:
  {"generated": date, "routes": {"A21|O": [fare, ...], ...}}
Each array is aligned to the gov API stop sequence for that direction
(same length), with null where a stop could not be matched.

Alignment is by stop name, because TD route variants and direction
numbering do not line up with the gov API: one route name can have
several TD ROUTE_IDs (time-of-day / special variants) and ROUTE_SEQ 1
is not always Citybus outbound. For each gov direction we try every TD
variant with the same route name (both ROUTE_SEQs), pick the best
longest-common-subsequence match on normalized stop names, and map the
TD fares onto the gov sequence through that alignment. Directions
whose name coverage is under 70% are omitted (app hides the fare
rather than guess).
"""
import json, os, re, sys, urllib.request
import xml.etree.ElementTree as ET
from datetime import date

BASE = "https://static.data.gov.hk/td/routes-fares-xml/"
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "data", "ctb-fares.json")
SEED = os.path.join(HERE, "..", "data", "ctb-nlb.json")
MIN_COVERAGE = 0.70

def rows(name):
    # Optional local cache for iteration: CTB_FARES_CACHE=/tmp/td-xml
    cache = os.environ.get("CTB_FARES_CACHE")
    path = os.path.join(cache, name) if cache else None
    if path and os.path.exists(path):
        src = open(path, "rb")
    else:
        req = urllib.request.Request(BASE + name,
                                     headers={"User-Agent": "Mozilla/5.0"})
        src = urllib.request.urlopen(req, timeout=120)
    with src as r:
        for _, el in ET.iterparse(r):
            if el.tag in ("ROUTE", "RSTOP", "STOP", "FARE"):
                yield {c.tag: c.text for c in el}
                el.clear()

def normalize(name):
    """Make TD and gov stop names comparable."""
    s = (name or "").strip()
    if "/" in s:                              # joint-route dual name
        s = s.rsplit("/", 1)[-1]              # (KMB name/<br>CTB name)
    s = re.sub(r"<[^>]+>", "", s)
    s = s.split(",")[0].split("，")[0]        # drop street suffix
    s = re.sub(r"[\s()（）·・\-—]", "", s)
    for suffix in ("巴士總站", "總站", "巴士站"):
        if s.endswith(suffix) and len(s) > len(suffix):
            s = s[:-len(suffix)]
    return s

def lcs_map(a, b):
    """Longest common subsequence of name lists a (gov) and b (TD).
    Returns dict gov_index -> td_index for matched pairs."""
    n, m = len(a), len(b)
    dp = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        ai, dpi, dpi1 = a[i], dp[i], dp[i + 1]
        for j in range(m - 1, -1, -1):
            dpi[j] = dpi1[j + 1] + 1 if ai and ai == b[j] \
                else max(dpi1[j], dpi[j + 1])
    out, i, j = {}, 0, 0
    while i < n and j < m:
        if a[i] and a[i] == b[j]:
            out[i] = j
            i += 1
            j += 1
        elif dp[i + 1][j] >= dp[i][j + 1]:
            i += 1
        else:
            j += 1
    return out

def main():
    seed = json.load(open(SEED, encoding="utf-8"))
    gov = [r for r in seed["routes"] if r["co"] == "CTB"]
    stops = seed["stops"]
    print(f"gov CTB directions: {len(gov)}", flush=True)

    routes = {}  # route_id -> route name, Citybus-involved only
    for r in rows("ROUTE_BUS.xml"):
        if "CTB" in (r.get("COMPANY_CODE") or ""):
            routes[r["ROUTE_ID"]] = r["ROUTE_NAMEE"]
    print(f"TD ctb route variants: {len(routes)}", flush=True)

    # TD variants grouped by route name:
    # name -> [(route_id, route_seq, [stop_seq...], [normalized name...])]
    raw = {}
    for s in rows("RSTOP_BUS.xml"):
        if s["ROUTE_ID"] in routes:
            raw.setdefault((s["ROUTE_ID"], s["ROUTE_SEQ"]), {})[
                int(s["STOP_SEQ"])] = normalize(s.get("STOP_NAMEC"))
    variants = {}
    for (rid, rseq), stopmap in raw.items():
        seqs = sorted(stopmap)
        variants.setdefault(routes[rid], []).append(
            (rid, rseq, seqs, [stopmap[q] for q in seqs]))
    print(f"TD variants with stops: {sum(len(v) for v in variants.values())}",
          flush=True)

    # fare to terminus: max OFF_SEQ price per ON_SEQ (section fares only
    # fall as you ride further, so the furthest drop-off is the full
    # boarding fare from that stop)
    fare = {}  # (route_id, route_seq, on_seq) -> (off_seq, price)
    for f in rows("FARE_BUS.xml"):
        if f["ROUTE_ID"] not in routes:
            continue
        key = (f["ROUTE_ID"], f["ROUTE_SEQ"], int(f["ON_SEQ"]))
        off = int(f["OFF_SEQ"])
        if key not in fare or off > fare[key][0]:
            fare[key] = (off, float(f["PRICE"]))
    print(f"fare rows kept: {len(fare)}", flush=True)

    out, skipped = {}, []
    for r in gov:
        gov_names = [normalize((stops.get(f"CTB|{sid}") or [""])[0])
                     for sid in r["stops"]]
        best = None  # (matched, variant, mapping)
        for var in variants.get(r["route"], []):
            mapping = lcs_map(gov_names, var[3])
            if best is None or len(mapping) > best[0]:
                best = (len(mapping), var, mapping)
        key = f"{r['route']}|{r['bound']}"
        if not best or not gov_names or \
                best[0] / len(gov_names) < MIN_COVERAGE:
            skipped.append(key)
            continue
        _, (rid, rseq, seqs, _), mapping = best
        pts = []
        for i in range(len(gov_names)):
            f = fare.get((rid, rseq, seqs[mapping[i]])) if i in mapping \
                else None
            pts.append(f[1] if f else None)
        if any(p is not None for p in pts):
            out[key] = pts
        else:
            skipped.append(key)

    data = {"generated": date.today().isoformat(), "routes": out}
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(out)}/{len(gov)} directions with fares, "
          f"{len(skipped)} skipped (<{int(MIN_COVERAGE*100)}% name match "
          f"or no TD variant), wrote {OUT} ({os.path.getsize(OUT)} bytes)")

if __name__ == "__main__":
    sys.exit(main())
