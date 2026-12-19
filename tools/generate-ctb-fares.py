#!/usr/bin/env python3
"""Generate data/ctb-fares.json: Citybus boarding fare per stop.

Source: Transport Department "Routes and fares of public transport (XML)"
on DATA.GOV.HK (updated twice a month):
  https://static.data.gov.hk/td/routes-fares-xml/ROUTE_BUS.xml
  https://static.data.gov.hk/td/routes-fares-xml/RSTOP_BUS.xml
  https://static.data.gov.hk/td/routes-fares-xml/FARE_BUS.xml
The Citybus open ETA API has no fares, so this seed fills the gap.
Fare stored per stop = section fare from that stop to the terminus
(same convention as the KMB seed). Output:
  {"generated": date, "routes": {"A21|O": [fare, ...], ...}}
Fares are in stop-sequence order; the app applies them only when the
Citybus API stop list has the same length.
ROUTE_SEQ 1 = outbound, 2 = inbound. Joint routes (KMB+CTB etc.) are
included under their route number; the app only reads them for CTB legs.
"""
import json, os, sys, urllib.request
import xml.etree.ElementTree as ET
from datetime import date

BASE = "https://static.data.gov.hk/td/routes-fares-xml/"
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "ctb-fares.json")

def rows(name):
    req = urllib.request.Request(BASE + name, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=120) as r:
        for _, el in ET.iterparse(r):
            if el.tag in ("ROUTE", "RSTOP", "STOP", "FARE"):
                yield {c.tag: c.text for c in el}
                el.clear()

def main():
    routes = {}  # route_id -> route name, Citybus-involved only
    for r in rows("ROUTE_BUS.xml"):
        if "CTB" in (r.get("COMPANY_CODE") or ""):
            routes[r["ROUTE_ID"]] = r["ROUTE_NAMEE"]
    print(f"ctb routes: {len(routes)}", flush=True)


    seqs = {}  # (route_id, route_seq) -> {stop_seq: stop_id}
    for s in rows("RSTOP_BUS.xml"):
        if s["ROUTE_ID"] in routes:
            seqs.setdefault((s["ROUTE_ID"], s["ROUTE_SEQ"]), {})[
                int(s["STOP_SEQ"])] = s["STOP_ID"]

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

    out = {}
    for (rid, rseq), stopmap in seqs.items():
        bound = "O" if rseq == "1" else "I"
        pts = []
        for seq in sorted(stopmap):
            f = fare.get((rid, rseq, seq))
            pts.append(f[1] if f else None)
        if any(p is not None for p in pts):
            key = f"{routes[rid]}|{bound}"
            # joint/special variants share a route number: keep the longest
            if key not in out or len(pts) > len(out[key]):
                out[key] = pts
    data = {"generated": date.today().isoformat(), "routes": out}
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(out)} route-directions, wrote {OUT} ({os.path.getsize(OUT)} bytes)")

if __name__ == "__main__":
    sys.exit(main())
