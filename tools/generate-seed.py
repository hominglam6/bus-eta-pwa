#!/usr/bin/env python3
"""Generate data/stop-codes.json: stop codes (TM434) + fares per route/bound/service.

Sources:
- https://data.etabus.gov.hk/v1/transport/kmb/route/ and route-stop/... (stop ids by seq)
- http://search.kmb.hk/KMBWebSite/Function/FunctionRequest.ashx?action=getstops
  (HTTP only, so this must run at build time, not in the browser)

Mapping: search.kmb bound 1 = API bound O, bound 2 = API bound I.
Stops aligned by sequence, verified by Chinese name similarity.
"""
import json, re, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta

API = "https://data.etabus.gov.hk/v1/transport/kmb"
SEARCH = "http://search.kmb.hk/KMBWebSite/Function/FunctionRequest.ashx"
UA = {"User-Agent": "Mozilla/5.0 (bus-pwa seed generator)"}
CODE_RE = re.compile(r"\(([A-Z]{2}\d{3})\)")

def fetch(url, tries=3):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.loads(r.read().decode("utf-8", "replace"))
        except Exception:
            if i == tries - 1:
                return None
            time.sleep(1 + i)

def norm(name):
    return re.sub(r"[\s　()（）\-－]", "", CODE_RE.sub("", name or ""))

def name_match(a, b):
    a, b = norm(a), norm(b)
    if not a or not b:
        return False
    return a == b or a in b or b in a

def main():
    routes = fetch(f"{API}/route/")["data"]
    stops = {s["stop"]: s for s in fetch(f"{API}/stop/")["data"]}
    print(f"routes={len(routes)} stops={len(stops)}", flush=True)

    def work(r):
        route, bound, svc = r["route"], r["bound"], r["service_type"]
        word = "inbound" if bound == "I" else "outbound"
        rs = fetch(f"{API}/route-stop/{route}/{word}/{svc}")
        sbound = "2" if bound == "I" else "1"
        gs = fetch(f"{SEARCH}?action=getstops&route={route}&bound={sbound}&serviceType={svc}")
        if not rs or not gs:
            return (r, None, "fetch-failed")
        api_stops = sorted(rs.get("data") or [], key=lambda x: int(x["seq"]))
        kmb_stops = sorted((gs.get("data") or {}).get("routeStops") or [],
                           key=lambda x: int(x["Seq"]))
        if not api_stops or not kmb_stops:
            return (r, None, "empty")
        if len(api_stops) != len(kmb_stops):
            return (r, None, f"count {len(api_stops)}!={len(kmb_stops)}")
        codes, fares, matched = [], [], 0
        for a, k in zip(api_stops, kmb_stops):
            m = CODE_RE.search(k.get("CName") or "")
            code = m.group(1) if m else ""
            fare = k.get("AirFare") or ""
            try:
                fare = f"{float(fare):g}" if fare else ""
            except ValueError:
                fare = ""
            if name_match(stops.get(a["stop"], {}).get("name_tc"), k.get("CName")):
                matched += 1
            else:
                code, fare = "", ""  # do not guess on mismatch
            codes.append(code); fares.append(fare)
        if matched < len(api_stops) * 0.6:
            return (r, None, f"name-match {matched}/{len(api_stops)}")
        return (r, {"c": ",".join(codes), "f": ",".join(fares),
                    "ids": [a["stop"] for a in api_stops]}, "ok")

    out_routes, stop_codes = {}, defaultdict(Counter)
    stats = Counter()
    with ThreadPoolExecutor(max_workers=10) as ex:
        for i, (r, data, why) in enumerate(ex.map(work, routes), 1):
            stats[why if why == "ok" else why.split()[0]] += 1
            if data:
                key = f"{r['route']}|{r['bound']}|{r['service_type']}"
                ids = data.pop("ids")
                out_routes[key] = data
                for sid, code in zip(ids, data["c"].split(",")):
                    if code:
                        stop_codes[sid][code] += 1
            if i % 200 == 0:
                print(i, dict(stats), flush=True)

    stops_out = {sid: c.most_common(1)[0][0] for sid, c in stop_codes.items()}
    hkt = timezone(timedelta(hours=8))
    seed = {
        "generated": datetime.now(hkt).strftime("%Y-%m-%d"),
        "routes": out_routes,
        "stops": stops_out,
    }
    path = "data/stop-codes.json"
    with open(path, "w", encoding="utf-8") as f:
        json.dump(seed, f, ensure_ascii=False, separators=(",", ":"))
    coded = len(stops_out)
    print(f"done routes_ok={len(out_routes)}/{len(routes)} stats={dict(stats)}")
    print(f"stops coded {coded}/{len(stops)} = {coded/len(stops):.1%}")
    print("TM434 check:", [sid for sid, c in stops_out.items() if c == "TM434"],
          [stops[s]["name_tc"] for s, c in stops_out.items() if c == "TM434"])
    print("259D|I|1:", out_routes.get("259D|I|1"))

if __name__ == "__main__":
    main()
