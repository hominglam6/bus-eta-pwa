#!/usr/bin/env python3
"""Poll TD special traffic news (v1+v2), append new/changed road
incidents to data/traffic.json with first-seen time (HKT)."""
import json, re, urllib.request, xml.etree.ElementTree as ET
from datetime import datetime, timezone, timedelta
from pathlib import Path

HKT = timezone(timedelta(hours=8))
OUT = Path(__file__).resolve().parent.parent / "data" / "traffic.json"
ROAD = re.compile(r"交通意外|車輛故障|封閉|解封|行車緩慢|交通繁忙|交通擠塞|改道|水管|緊急維修|恢復正常")
NONROAD = re.compile(r"渡輪|高速鐵路|鐵路綫|列車|航線")

def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "bus-eta-pwa"})
    return urllib.request.urlopen(req, timeout=30).read()

def main():
    now = datetime.now(HKT)
    stamp = now.strftime("%Y-%m-%d %H:%M")
    items = []
    # v2: structured, announcement time + status
    try:
        root = ET.fromstring(fetch("https://www.td.gov.hk/tc/special_news/trafficnews.xml"))
        for m in root.iter("message"):
            g = lambda t: (m.findtext(t) or "").strip()
            text = g("CONTENT_CN")
            if not text: continue
            items.append({"time": g("ANNOUNCEMENT_DATE")[11:16] or stamp[11:],
                          "date": g("ANNOUNCEMENT_DATE")[:10] or stamp[:10],
                          "title": f"{g('INCIDENT_DETAIL_CN')}：{g('LOCATION_CN')}" +
                                   (f"近{g('NEAR_LANDMARK_CN')}" if g("NEAR_LANDMARK_CN") else ""),
                          "status": g("INCIDENT_STATUS_CN"), "text": text})
    except Exception as e:
        print("v2 failed", e)
    # v1: more messages, no incident time -> first-seen stamp
    try:
        root = ET.fromstring(fetch("https://resource.data.one.gov.hk/td/tc/specialtrafficnews.xml"))
        ns = {"t": "http://data.one.gov.hk/td"}
        for m in root.findall("t:message", ns):
            text = (m.findtext("t:ChinShort", "", ns) or "").strip()
            if not text or not ROAD.search(text) or NONROAD.search(text): continue
            if any(text[:30] in x["text"] or x["text"][:30] in text for x in items): continue
            cause = re.search(r"因(交通意外|車輛故障|水管爆裂|水管緊急維修|緊急渠務工程|緊急路面維修|路面維修|火警)", text)
            road = re.search(r"(?:[，。]|封閉的)([^，。()（）]{2,20}?(?:道西|道東|道南|道北|道|街|公路|隧道|橋|路|徑))", text)
            title = ""
            if cause and road:
                label = {"交通意外": "交通意外", "車輛故障": "壞車"}.get(cause.group(1), cause.group(1))
                title = f"{label}：{road.group(1).strip()}"
            items.append({"time": stamp[11:], "date": stamp[:10],
                          "title": title, "status": "", "text": text})
    except Exception as e:
        print("v1 failed", e)

    old = []
    if OUT.exists():
        try: old = json.loads(OUT.read_text())
        except Exception: old = []
    seen = {(x["date"], x["text"]) for x in old}
    fresh = [x for x in items if (x["date"], x["text"]) not in seen]
    merged = fresh + old
    # keep last 3 days, max 100
    cutoff = (now - timedelta(days=3)).strftime("%Y-%m-%d")
    merged = [x for x in merged if x["date"] >= cutoff][:100]
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(json.dumps(merged, ensure_ascii=False, indent=1))
    print(f"{len(fresh)} new, {len(merged)} total")

if __name__ == "__main__":
    main()
