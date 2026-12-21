#!/usr/bin/env python3
"""Regenerate the Citybus + NLB stop seed from DATA.GOV.HK open APIs.

Sources (Transport Department via DATA.GOV.HK, rt.data.gov.hk v2):
  Citybus: /v2/transport/citybus/route/CTB
           /v2/transport/citybus/route-stop/CTB/{route}/{outbound|inbound}
           /v2/transport/citybus/stop/{stop_id}   (name + coords per stop)
  NLB:     /v2/transport/nlb/route.php?action=list
           /v2/transport/nlb/stop.php?action=list&routeId={id}
           (each NLB routeId is one direction; stops carry name/coords)

Why: the PWA's nearby page and planner direct-route finder need bulk
stop coordinates, which the live APIs only expose per route / per stop.
The seed bundles ordered stop lists (gov ETA API stop IDs) with each
stop's Chinese name and lat/lon. Live ETAs still come from the APIs.

Usage: python3 tools/generate-ctb-nlb-seed.py [output.json]
Default output: data/ctb-nlb.json next to this repo's other seeds.
"""
import json, os, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date

CTB = "https://rt.data.gov.hk/v2/transport/citybus"
NLB = "https://rt.data.gov.hk/v2/transport/nlb"
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(__file__), "..", "data", "ctb-nlb.json")
PARALLEL = 8

def fetch(url):
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "bus-pwa-seed/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception:
            if attempt == 2:
                raise
            time.sleep(1 + attempt)

def fetch_soft(url):
    try:
        return fetch(url)
    except Exception:
        return None

def main():
    t0 = time.time()
    routes, stats = [], {"ctb_dirs": 0, "ctb_empty_dirs": [], "nlb_dirs": 0,
                         "nlb_empty_dirs": [], "stop_lookup_failed": []}

    # ---- Citybus: route list, then ordered stops per direction ----
    ctb_routes = fetch(f"{CTB}/route/CTB")["data"]
    jobs = [(r, bound, word) for r in ctb_routes
            for bound, word in (("O", "outbound"), ("I", "inbound"))]
    def ctb_dir(job):
        r, bound, word = job
        j = fetch_soft(f"{CTB}/route-stop/CTB/{r['route']}/{word}")
        stops = sorted((j or {}).get("data") or [], key=lambda x: x["seq"])
        return r, bound, [s["stop"] for s in stops]
    with ThreadPoolExecutor(PARALLEL) as ex:
        ctb_dirs = list(ex.map(ctb_dir, jobs))

    # ---- Citybus: name/coords per unique stop ----
    stop_ids = sorted({sid for _, _, ids in ctb_dirs for sid in ids})
    def ctb_stop(sid):
        j = fetch_soft(f"{CTB}/stop/{sid}")
        d = (j or {}).get("data") or {}
        if d.get("name_tc") and d.get("lat") and d.get("long"):
            return sid, [sid, d["name_tc"].strip(),
                         round(float(d["lat"]), 6), round(float(d["long"]), 6)]
        return sid, None
    with ThreadPoolExecutor(PARALLEL) as ex:
        stop_info = dict(ex.map(ctb_stop, stop_ids))
    stats["stop_lookup_failed"] = [s for s, v in stop_info.items() if v is None]

    for r, bound, ids in ctb_dirs:
        if not ids:
            stats["ctb_empty_dirs"].append(f"{r['route']}|{bound}")
            continue
        stats["ctb_dirs"] += 1
        routes.append({
            "co": "CTB", "route": r["route"], "bound": bound, "svc": "1",
            "orig": r["orig_tc"] if bound == "O" else r["dest_tc"],
            "dest": r["dest_tc"] if bound == "O" else r["orig_tc"],
            # stops whose lookup failed keep ID only (name/coords null)
            "stops": [stop_info[sid] or [sid, None, None, None] for sid in ids],
        })

    # ---- NLB: each routeId is one direction, stops carry everything ----
    nlb_routes = fetch(f"{NLB}/route.php?action=list")["routes"]
    def nlb_dir(r):
        j = fetch_soft(f"{NLB}/stop.php?action=list&routeId={r['routeId']}")
        return r, (j or {}).get("stops") or []
    with ThreadPoolExecutor(PARALLEL) as ex:
        nlb_dirs = list(ex.map(nlb_dir, nlb_routes))
    for r, stops in nlb_dirs:
        if not stops:
            stats["nlb_empty_dirs"].append(f"{r['routeNo']}|{r['routeId']}")
            continue
        stats["nlb_dirs"] += 1
        orig, _, dest = r["routeName_c"].partition(">")
        routes.append({
            "co": "NLB", "route": r["routeNo"], "bound": "O",
            "svc": str(r["routeId"]),
            "orig": orig.strip(), "dest": dest.strip() or r["routeName_c"],
            "stops": [[str(s["stopId"]), s["stopName_c"].strip(),
                       round(float(s["latitude"]), 6),
                       round(float(s["longitude"]), 6)] for s in stops],
        })

    # Compact form: stop name/coords stored once in "stops"
    # ("CTB|003208": [name, lat, lon]); routes carry ordered stop IDs.
    stops = {}
    for r in routes:
        for sid, name, lat, lon in r["stops"]:
            if name is not None:
                stops[f"{r['co']}|{sid}"] = [name, lat, lon]
        r["stops"] = [sid for sid, *_ in r["stops"]]
    data = {"source": "DATA.GOV.HK rt.data.gov.hk v2 citybus + nlb APIs",
            "generated": date.today().isoformat(),
            "stops": stops, "routes": routes}
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))

    uniq = {(r["co"], s[0]) for r in routes for s in r["stops"]}
    print(f"CTB route-directions: {stats['ctb_dirs']} "
          f"(empty: {len(stats['ctb_empty_dirs'])} {stats['ctb_empty_dirs'][:10]})")
    print(f"NLB route-directions: {stats['nlb_dirs']} "
          f"(empty: {len(stats['nlb_empty_dirs'])} {stats['nlb_empty_dirs'][:10]})")
    print(f"unique stops: {len(uniq)} "
          f"(CTB {sum(1 for c, _ in uniq if c == 'CTB')}, "
          f"NLB {sum(1 for c, _ in uniq if c == 'NLB')})")
    print(f"stop name/coords lookup failed: {len(stats['stop_lookup_failed'])} "
          f"{stats['stop_lookup_failed'][:10]}")
    print(f"seed: {OUT} {os.path.getsize(OUT)} bytes, "
          f"runtime {time.time() - t0:.0f}s")

if __name__ == "__main__":
    main()
