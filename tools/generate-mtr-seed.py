#!/usr/bin/env python3
"""Regenerate data/mtr-bus.json from MTR open data CSVs.

Sources (MTR Corporation, via DATA.GOV.HK "MTR routes, fares and
barrier-free facilities" dataset):
  https://opendata.mtr.com.hk/data/mtr_bus_routes.csv
  https://opendata.mtr.com.hk/data/mtr_bus_stops.csv
Run manually when MTR changes feeder routes; the PWA bundles the
result as a static seed (no live route-list API exists). Live ETAs
come from POST https://rt.data.gov.hk/v1/transport/mtr/bus/getSchedule
"""
import csv, io, json, os, sys, urllib.request
from datetime import date

BASE = "https://opendata.mtr.com.hk/data/"
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "mtr-bus.json")

def fetch_csv(name):
    with urllib.request.urlopen(BASE + name, timeout=30) as r:
        text = r.read().decode("utf-8-sig")
    return list(csv.DictReader(io.StringIO(text)))

def main():
    routes_csv = fetch_csv("mtr_bus_routes.csv")
    stops_csv = fetch_csv("mtr_bus_stops.csv")
    fares = {f["REFERENCE_ID"]: f["FARE_OCTO_ADULT"]
             for f in fetch_csv("mtr_bus_fares.csv")}
    stops_by = {}
    for s in stops_csv:
        stops_by.setdefault((s["REFERENCE_ID"], s["DIRECTION"]), []).append(s)
    out = []
    for r in routes_csv:
        for bound, line_key in (("O", "LINE_UP"), ("I", "LINE_DOWN")):
            stops = sorted(stops_by.get((r["REFERENCE_ID"], bound), []),
                           key=lambda s: int(s["STATION_SEQNO"]))
            if not stops or not r[line_key]:
                continue
            out.append({
                "route": r["ROUTE_ID"], "bound": bound, "svc": r["REFERENCE_ID"],
                "lineRef": r[line_key], "circ": r["IS_CIRCULAR"] == "1",
                "fare": fares.get(r["REFERENCE_ID"], ""),
                "orig": stops[0]["STATION_NAME_CHI"].strip(),
                "dest": stops[-1]["STATION_NAME_CHI"].strip(),
                "stops": [[s["STATION_ID"], s["STATION_NAME_CHI"].strip(),
                           float(s["STATION_LATITUDE"]), float(s["STATION_LONGITUDE"])]
                          for s in stops],
            })
    data = {"source": "opendata.mtr.com.hk mtr_bus_routes.csv + mtr_bus_stops.csv",
            "generated": date.today().isoformat(), "routes": out}
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    ids = sorted({r["route"] for r in out})
    print(f"{len(out)} route-directions, {len(ids)} routes: {', '.join(ids)}")
    print(f"wrote {OUT} ({os.path.getsize(OUT)} bytes)")

if __name__ == "__main__":
    sys.exit(main())
