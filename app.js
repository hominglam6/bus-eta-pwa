"use strict";
/* 超九巴 — truly client-side PWA.
   GPS is used locally only; favourites/recents stay in localStorage.
   ETA/catalogue come straight from data.etabus.gov.hk. */
const API = "https://data.etabus.gov.hk/v1/transport/kmb";
const CTB_API = "https://rt.data.gov.hk/v2/transport/citybus";
const NLB_API = "https://rt.data.gov.hk/v2/transport/nlb";
const MTR_ETA = "https://rt.data.gov.hk/v1/transport/mtr/bus/getSchedule";
const CO_LABEL = { MTR: "港鐵巴士", CTB: "城巴", NLB: "嶼巴" };
const $ = (s, el) => (el || document).querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

/* ---------- ETA pure logic (unit-tested in tools/test-eta.js) ---------- */
function etaMinutes(etaTs, now) { return Math.floor((etaTs - now) / 60000); }
function mergeEtas(list, now) {
  // list: [{ts, scheduled}] -> sorted, past dropped (60s grace), live+scheduled
  // duplicates within 2 min merged; guard: two live buses close together stay.
  const items = list.filter(e => e.ts > now - 60000).sort((a, b) => a.ts - b.ts);
  const out = [];
  for (const e of items) {
    const prev = out[out.length - 1];
    if (prev && e.ts - prev.ts <= 120000 && prev.scheduled !== e.scheduled) {
      if (prev.scheduled && !e.scheduled) out[out.length - 1] = e; // prefer live
      continue;
    }
    if (prev && e.ts - prev.ts < 30000 && prev.scheduled === e.scheduled) continue;
    out.push(e);
  }
  return out;
}
function etaLabel(ts, now) {
  const m = etaMinutes(ts, now);
  return m < 1 ? "即將到站" : m + " 分鐘";
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { etaMinutes, mergeEtas, etaLabel };
}

/* ---------- state ---------- */
let routes = [], stops = new Map(), seed = { routes: {}, stops: {} }, ctbFares = {};
let extraRoutes = [], mtrStops = new Map(); // MTR feeder / Citybus / NLB
let ctbNlb = { stops: {}, routes: [] }; // CTB/NLB stop seed (own crawl of gov APIs)
const allRoutes = () => routes.concat(extraRoutes);
const findRoute = (co, route, bound, svc) => allRoutes().find(r =>
  (r.co || "") === (co || "") && r.route === route && r.bound === bound &&
  String(r.service_type ?? r.svc) === String(svc));
let favourites = JSON.parse(localStorage.getItem("favourites") || "[]");
let recents = JSON.parse(localStorage.getItem("recents") || "[]").slice(0, 5);
let view = { name: "home" };
let pollFn = null, lastPoll = 0;

const favKey = f => [f.co || "", f.route, f.bound, f.svc, f.stop].join("|");
const isFav = f => favourites.some(x => favKey(x) === favKey(f));
function saveFavs() { localStorage.setItem("favourites", JSON.stringify(favourites)); }
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => t.hidden = true, 1800);
}
function toggleFav(f) {
  if (isFav(f)) { favourites = favourites.filter(x => favKey(x) !== favKey(f)); toast("已移除收藏"); }
  else { favourites.push(f); toast("已加入收藏"); }
  saveFavs(); render();
}
const stopCode = id => seed.stops[id] || "";
const stopName = id => (stops.get(id) || {}).name_tc || id;
const stopLabel = id => stopName(id) + (stopCode(id) ? ` (${stopCode(id)})` : "");

/* ---------- catalogue cache (IndexedDB, 24h) ---------- */
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("bus-pwa", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function cacheGet(k) {
  try {
    const db = await idb();
    return await new Promise(res => {
      const q = db.transaction("kv").objectStore("kv").get(k);
      q.onsuccess = () => res(q.result || null); q.onerror = () => res(null);
    });
  } catch { return null; }
}
async function cacheSet(k, v) {
  try {
    const db = await idb();
    db.transaction("kv", "readwrite").objectStore("kv").put(v, k);
  } catch { /* private mode etc. */ }
}
async function fetchJSON(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(url + " " + r.status);
  return r.json();
}
async function loadCatalogue() {
  const cached = await cacheGet("catalogue");
  if (cached && Date.now() - cached.ts < 24 * 3600e3) {
    routes = cached.routes; stops = new Map(cached.stops);
  } else {
    const [r, s] = await Promise.all([fetchJSON(API + "/route/"), fetchJSON(API + "/stop/")]);
    routes = r.data; stops = new Map(s.data.map(x => [x.stop, x]));
    cacheSet("catalogue", { ts: Date.now(), routes, stops: [...stops] });
  }
  try { seed = await fetchJSON("data/stop-codes.json"); } catch { /* codes optional */ }
  try { ctbFares = (await fetchJSON("data/ctb-fares.json")).routes || {}; } catch { /* fares optional */ }
  try { ctbNlb = await fetchJSON("data/ctb-nlb.json"); } catch { /* CTB/NLB seed optional */ }
  await loadExtraRoutes();
}
async function loadExtraRoutes() {
  extraRoutes = []; mtrStops = new Map();
  try {
    const mtr = await fetchJSON("data/mtr-bus.json");
    for (const r of mtr.routes) {
      extraRoutes.push({ co: "MTR", route: r.route, bound: r.bound, svc: r.svc,
        orig_tc: r.orig, dest_tc: r.dest, lineRef: r.lineRef, circ: r.circ,
        fare: r.fare, mtrStops: r.stops });
      for (const [id, name, lat, lon] of r.stops)
        if (!mtrStops.has(id)) mtrStops.set(id, { stop: id, name_tc: name, lat, long: lon, co: "MTR" });
    }
  } catch { /* MTR seed optional */ }
  let cached = await cacheGet("extraCatalogue");
  if (!cached || Date.now() - cached.ts >= 24 * 3600e3) {
    try {
      const [ctb, nlb] = await Promise.all([
        fetchJSON(CTB_API + "/route/CTB"), fetchJSON(NLB_API + "/route.php?action=list")]);
      cached = { ts: Date.now(), ctb: ctb.data, nlb: nlb.routes };
      cacheSet("extraCatalogue", cached);
    } catch { cached = cached || null; }
  }
  if (cached) {
    for (const r of cached.ctb) {
      extraRoutes.push({ co: "CTB", route: r.route, bound: "O", svc: "1", orig_tc: r.orig_tc, dest_tc: r.dest_tc });
      extraRoutes.push({ co: "CTB", route: r.route, bound: "I", svc: "1", orig_tc: r.dest_tc, dest_tc: r.orig_tc });
    }
    for (const r of cached.nlb) {
      const [orig, dest] = r.routeName_c.split(">").map(x => x.trim());
      extraRoutes.push({ co: "NLB", route: r.routeNo, bound: "O", svc: String(r.routeId),
        orig_tc: orig || "", dest_tc: dest || r.routeName_c });
    }
  }
}

/* ---------- ETA fetching ---------- */
function toEtaItems(data, bound, svc) {
  return (data || [])
    .filter(e => e.eta && (!bound || e.dir === bound) && (!svc || String(e.service_type) === String(svc)))
    .map(e => ({ ts: Date.parse(e.eta), scheduled: /原定|預定|Scheduled/.test(e.rmk_tc + e.rmk_en),
                 dest: e.dest_tc, route: e.route, dir: e.dir, svc: String(e.service_type) }));
}
async function routeEta(stopId, route, bound, svc, co) {
  const now = Date.now();
  if (co === "MTR") {
    const info = findRoute(co, route, bound, svc);
    const j = await mtrSchedule(route);
    const stop = (j.busStop || []).find(x => x.busStopId === stopId);
    const items = (stop ? stop.bus || [] : [])
      .filter(b => !info || b.lineRef === info.lineRef)
      .map(b => {
        let secs = +b.arrivalTimeInSecond;
        if (!(secs >= 0) || secs >= 108000) secs = +b.departureTimeInSecond;
        return { ts: now + secs * 1000, scheduled: b.isScheduled === "1" };
      }).filter(e => isFinite(e.ts));
    return mergeEtas(items, now).slice(0, 3);
  }
  if (co === "CTB") {
    const j = await fetchJSON(`${CTB_API}/eta/CTB/${stopId}/${route}`);
    const items = (j.data || []).filter(e => e.eta && e.dir === bound)
      .map(e => ({ ts: Date.parse(e.eta),
        scheduled: /預定|原定|Scheduled/.test((e.rmk_tc || "") + (e.rmk_en || "")) }));
    return mergeEtas(items, now).slice(0, 3);
  }
  if (co === "NLB") {
    const j = await fetchJSON(`${NLB_API}/stop.php?action=estimatedArrivals&routeId=${svc}&stopId=${stopId}&language=zh`);
    const items = (j.estimatedArrivals || []).filter(e => e.estimatedArrivalTime && !e.departed)
      .map(e => ({ ts: Date.parse(e.estimatedArrivalTime.replace(" ", "T") + "+08:00"),
        scheduled: !!e.noGPS }));
    return mergeEtas(items, now).slice(0, 3);
  }
  const j = await fetchJSON(`${API}/eta/${stopId}/${route}/${svc}`);
  return mergeEtas(toEtaItems(j.data, bound, svc), now).slice(0, 3);
}
let mtrSchedCache = {};
async function mtrSchedule(route) {
  const c = mtrSchedCache[route];
  if (c && Date.now() - c.ts < 4000) return c.data;
  const r = await fetch(MTR_ETA, { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ routeName: route, language: "zh" }) });
  if (!r.ok) throw new Error("MTR ETA " + r.status);
  const data = await r.json();
  mtrSchedCache[route] = { ts: Date.now(), data };
  return data;
}
function etaRowsHTML(items) {
  if (!items.length) return `<div class="etaRow"><span class="rmk">暫時沒有預定班次</span></div>`;
  const now = Date.now();
  return items.map(e => {
    const m = etaMinutes(e.ts, now);
    const clock = new Date(e.ts).toLocaleTimeString("zh-HK", { hour: "2-digit", minute: "2-digit", hour12: false });
    return `<div class="etaRow"><span class="m ${m < 1 ? "due" : ""}" data-eta="${e.ts}">${m < 1 ? "即將到站" : m + " <small>分鐘</small>"}</span>` +
      `<span class="clock">${clock}</span>${e.scheduled ? `<span class="rmk">預定班次</span>` : ""}</div>`;
  }).join("");
}
function bigMinsHTML(items) {
  if (!items.length) return `<div class="mins"><div class="next">暫時沒有<br>預定班次</div></div>`;
  const now = Date.now(), m0 = etaMinutes(items[0].ts, now);
  const big = m0 < 1 ? "即將到站" : `${m0} <small>分鐘</small>`;
  const next = items[1] ? `<div class="next" data-eta-next="${items[1].ts}">次班 ${etaLabel(items[1].ts, now)}</div>` : "";
  return `<div class="mins"><div class="big" data-eta-big="${items[0].ts}">${big}</div>${next}</div>`;
}
/* 1s local countdown tick: update minute labels without network */
setInterval(() => {
  const now = Date.now();
  document.querySelectorAll("[data-eta]").forEach(el => {
    const m = etaMinutes(+el.dataset.eta, now);
    el.classList.toggle("due", m < 1);
    el.innerHTML = m < 1 ? "即將到站" : m + " <small>分鐘</small>";
  });
  document.querySelectorAll("[data-eta-big]").forEach(el => {
    el.innerHTML = etaLabel(+el.dataset.etaBig, now).replace(" 分鐘", " <small>分鐘</small>");
  });
  document.querySelectorAll("[data-eta-next]").forEach(el => {
    el.textContent = "次班 " + etaLabel(+el.dataset.etaNext, now);
  });
  if (pollFn && !document.hidden && now - lastPoll >= 5000) runPoll();
}, 1000);
function refreshBusy(on) {
  const b = $("#refreshBtn");
  b.disabled = on;
  b.innerHTML = on ? '<span class="spin">↻</span> 更新緊…' : "↻ 更新";
}
async function runPoll() {
  if (!pollFn) return;
  lastPoll = Date.now();
  refreshBusy(true);
  try {
    await pollFn();
    $("#updatedAt").textContent = "更新於 " + new Date().toLocaleTimeString("zh-HK", { hour12: false });
  } catch { /* keep old data */ }
  refreshBusy(false);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) runPoll(); });
window.addEventListener("focus", runPoll);
$("#refreshBtn").onclick = () => {
  // On the nearby page, refresh means re-locate and rebuild the stop
  // list (ETA already auto-refreshes every 5s elsewhere).
  if (view.name === "nearby" && nearbyMode === "near") {
    nearbyList = null; gpsError = ""; nearMapView = null; walkLast = null; renderNearby();
  } else if (view.name === "plan") {
    refreshBusy(true);
    Promise.resolve(planSearch()).finally(() => {
      $("#updatedAt").textContent = "更新於 " + new Date().toLocaleTimeString("zh-HK", { hour12: false });
      refreshBusy(false);
    });
  } else runPoll();
};
function setPoll(fn) {
  pollFn = fn;
  $("#updatedBar").hidden = !fn;
  if (fn) runPoll();
}

/* ---------- navigation ---------- */
function go(v) { view = v; window.scrollTo(0, 0); render(); }
document.querySelectorAll("#tabs button").forEach(b => b.onclick = () => go({ name: b.dataset.tab }));
$("#backBtn").onclick = () => go(view.back || { name: "home" });

function render() {
  if (view.name !== "route") stopLiveLocation();
  if (view.name !== "plan") stopJourneyWatch();
  const tab = view.name === "route" || view.name === "stop" ? (view.tab || "search") : view.name;
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  $("#backBtn").hidden = !(view.name === "route" || view.name === "stop");
  $("#swapBtn").hidden = view.name !== "route";
  setPoll(null);
  ({ home: renderHome, fav: renderFav, search: renderSearch,
     nearby: renderNearby, route: renderRoute, stop: renderStop, plan: renderPlan }[view.name] || renderHome)();
}
function favRowHTML(f) {
  return `<div class="row" data-favrow="${esc(favKey(f))}">
    <div class="routeNo">${esc(f.route)}</div>
    <div class="dest"><span class="to">往</span> <span class="name">${esc(f.dest)}${f.co ? ` - ${CO_LABEL[f.co]}` : ""}</span>
      <div class="sub">${esc(f.stopName)}${f.code ? ` (${esc(f.code)})` : ""}</div>
      <div><span class="favBtn on">★ 已收藏</span>
      <button class="removeBtn" data-remove="${esc(favKey(f))}">移除</button></div></div>
    <div data-faveta="${esc(favKey(f))}"><div class="mins"><div class="next">載入中…</div></div></div></div>`;
}
function bindFavRows(el) {
  el.querySelectorAll("[data-remove]").forEach(b => b.onclick = e => {
    e.stopPropagation();
    favourites = favourites.filter(x => favKey(x) !== b.dataset.remove);
    saveFavs(); toast("已移除收藏"); render();
  });
  el.querySelectorAll("[data-favrow]").forEach(r => r.onclick = () => {
    const f = favourites.find(x => favKey(x) === r.dataset.favrow);
    if (f) go({ name: "route", co: f.co, route: f.route, bound: f.bound, svc: f.svc, selStop: f.stop, tab: view.name, back: { name: view.name } });
  });
}
async function pollFavs() {
  await Promise.all(favourites.map(async f => {
    const cell = document.querySelector(`[data-faveta="${CSS.escape(favKey(f))}"]`);
    if (!cell) return;
    try { cell.innerHTML = bigMinsHTML(await routeEta(f.stop, f.route, f.bound, f.svc, f.co)); } catch {}
  }));
}
/* ---------- service health warning (home) ----------
   Lightweight real API calls (HTTP 200 = up), 5s timeout, parallel,
   cached 5 min in memory; never blocks home render. Same endpoints
   the app already uses, generic queries only, no user data. */
let healthCache = null, healthPromise = null;
const HEALTH_CHECKS = [
  { msg: "地名搜尋暫時用唔到，規劃請用地圖撳位",
    url: "https://photon.komoot.io/api/?limit=1&lang=default" +
      "&bbox=113.8,22.15,114.45,22.6&q=" + encodeURIComponent("香港") },
  { msg: "轉車規劃暫時用唔到",
    url: "https://api.transitous.org/api/v1/plan?fromPlace=22.3193,114.1694" +
      "&toPlace=22.2819,114.1588&numItineraries=1&transitModes=BUS" },
  { msg: "交通消息暫時更新唔到",
    url: "https://resource.data.one.gov.hk/td/tc/specialtrafficnews.xml" },
  { msg: "即時到站暫時用唔到",
    url: API + "/eta/18492910339410B1/1A/1" }, // any valid stop; empty data still 200
];
async function checkHealth() {
  const results = await Promise.all(HEALTH_CHECKS.map(async c => {
    try {
      const r = await fetch(c.url, { signal: AbortSignal.timeout(5000) });
      try { r.body?.cancel(); } catch {}
      return r.ok ? "" : c.msg;
    } catch { return c.msg; }
  }));
  return results.filter(Boolean);
}
function loadHealth() {
  const show = fails => {
    const box = $("#healthWarn");
    if (!box || view.name !== "home") return;
    box.innerHTML = fails.length
      ? `<div class="healthWarn">${fails.map(esc).join("<br>")}</div>` : "";
  };
  if (healthCache && Date.now() - healthCache.at < 5 * 60e3) {
    show(healthCache.fails); return;
  }
  if (!healthPromise) healthPromise = checkHealth()
    .then(fails => { healthCache = { at: Date.now(), fails }; return fails; })
    .finally(() => healthPromise = null);
  healthPromise.then(show);
}
function renderHome() {
  $("#title").textContent = "超九巴";
  const el = $("#view");
  let h = `<div id="healthWarn"></div>`;
  if (!recents.length)
    h += `<p class="hint">去「搜尋」搵路線，或者「鄰近」睇附近車站。</p>`;
  if (recents.length) {
    h += `<div class="sectionTitle">最近搜尋</div>` + recents.map(r =>
      `<button class="row" data-recent="${esc(r.co || "")}|${esc(r.route)}|${r.bound}|${r.svc}">
        <div class="routeNo">${esc(r.route)}</div>
        <div class="dest"><span class="to">往</span> <span class="name">${esc(r.dest)}${r.co ? ` - ${CO_LABEL[r.co]}` : ""}</span></div>
        <span class="chev">›</span></button>`).join("");
  }
  h += `<div class="sectionTitle">交通消息</div><div id="trafficNews"><p class="hint">載入中…</p></div>`;
  el.innerHTML = h;
  loadHealth();
  loadTrafficNews();
  el.querySelectorAll("[data-recent]").forEach(b => b.onclick = () => {
    const [co, route, bound, svc] = b.dataset.recent.split("|");
    go({ name: "route", co: co || undefined, route, bound, svc, tab: "home", back: { name: "home" } });
  });
}
let trafficCache = null, trafficAt = 0, trafficAll = false, trafficTab = "全部", trafficBusy = false;
const TRAFFIC_REGIONS = {
  "港島": /港島|中環|灣仔|銅鑼灣|北角|鰂魚涌|太古|筲箕灣|柴灣|香港仔|薄扶林|西營盤|上環|跑馬地|大坑|天后|炮台山|西灣河|杏花邨|小西灣|赤柱|淺水灣|黃竹坑|鴨脷洲|田灣|石澳|山頂|羅便臣道|般咸道|堅尼地道|告士打道|干諾道|夏慇道|東區走廊|英皇道|筲箕灣道|柴灣道|黃泥涌|司徒拔道|大潭道|香島道|南朗山道|香港仔隧道|西區海底隧道|東區海底隧道/,
  "九龍": /九龍|尖沙咀|油麻地|旺角|太子|深水埗|長沙灣|荔枝角|美孚|九龍塘|石硤尾|黃大仙|鑽石山|新蒲崗|九龍灣|牛頭角|觀塘|藍田|油塘|九龍城|土瓜灣|紅磡|何文田|佐敦|大角咀|啟德|彩虹|樂富|慈雲山|秀茂坪|順利|彌敦道|亞皆老街|窩打老道|太子道|界限街|長沙灣道|青山道|大埔道|龍翔道|觀塘道|啟德隧道|海底隧道|獅子山隧道|大老山隧道|將軍澳隧道|東九龍走廊|西九龍|勵業街|海濱道|上鄉道/,
  "新界": /新界|屯門|元朗|天水圍|荃灣|葵涌|青衣|沙田|大圍|馬鞍山|大埔|粉嶺|上水|西貢|將軍澳|調景嶺|坑口|寶琳|東涌|大嶼山|機場|屯門公路|青山公路|元朗公路|粉嶺公路|吐露港|大埔公路|沙田路|城門隧道|大欖隧道|汀九橋|青馬大橋|龍富路|東涌道|北大嶼山|新田公路|古洞|落馬洲|文錦渡|沙頭角|打鼓嶺|流浮山|洪水橋|錦田|石崗|大帽山|荃錦公路|西貢公路|清水灣道|將軍澳道|寶琳路|環保大道|德士古道/,
};
function trafficRegion(x) {
  const t = x.title || x.text;
  for (const [r, re] of Object.entries(TRAFFIC_REGIONS)) if (re.test(t)) return r;
  return "";
}
function trafficAgo(x) {
  if (!x.date || !x.time) return "";
  const mins = Math.max(0, Math.floor((Date.now() - new Date(x.date + "T" + x.time + ":00+08:00")) / 60000));
  if (mins < 60) return mins + "分鐘前";
  if (mins < 1440) return Math.floor(mins / 60) + "小時前";
  return Math.floor(mins / 1440) + "日前";
}
function trafficTitle(text) {
  const cause = text.match(/因(交通意外|車輛故障|水管爆裂|水管緊急維修|緊急渠務工程|緊急路面維修|路面維修|火警)/);
  const road = text.match(/(?:[，。]|封閉的)([^，。()（）]{2,20}?(?:道西|道東|道南|道北|道|街|公路|隧道|橋|路|徑))/);
  if (!cause || !road) return "";
  const label = { "交通意外": "交通意外", "車輛故障": "壞車" }[cause[1]] || cause[1];
  return `${label}：${road[1].trim()}`;
}
async function fetchLiveTraffic() {
  const out = [];
  try {
    const xml = await (await fetch("https://www.td.gov.hk/tc/special_news/trafficnews.xml",
      { signal: AbortSignal.timeout(10000) })).text();
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const get = (m, t) => (m.querySelector(t)?.textContent || "").trim();
    doc.querySelectorAll("message").forEach(m => {
      const text = get(m, "CONTENT_CN");
      if (!text) return;
      out.push({ time: get(m, "ANNOUNCEMENT_DATE").slice(11, 16),
        title: `${get(m, "INCIDENT_DETAIL_CN")}：${get(m, "LOCATION_CN")}` +
          (get(m, "NEAR_LANDMARK_CN") ? "近" + get(m, "NEAR_LANDMARK_CN") : ""),
        status: get(m, "INCIDENT_STATUS_CN"), text });
    });
  } catch { /* archive only */ }
  try {
    const xml = await (await fetch("https://resource.data.one.gov.hk/td/tc/specialtrafficnews.xml",
      { signal: AbortSignal.timeout(10000) })).text();
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const now = new Date().toTimeString().slice(0, 5);
    doc.querySelectorAll("message").forEach(m => {
      const text = (m.querySelector("ChinShort")?.textContent || "").trim();
      if (!text || !/交通意外|車輛故障|封閉|解封|行車緩慢|交通繁忙|交通擠塞|改道|水管|緊急維修|恢復正常/.test(text) ||
          /渡輪|高速鐵路|鐵路綫|列車|航線/.test(text)) return;
      if (out.some(x => text.slice(0, 30) && x.text.includes(text.slice(0, 30)))) return;
      out.push({ time: "", title: trafficTitle(text), status: "", text });
    });
  } catch { /* archive only */ }
  return out;
}
async function loadTrafficNews(force) {
  const box = $("#trafficNews");
  if (!box) return;
  try {
    if (force || !trafficCache || Date.now() - trafficAt > 120000) {
      const [archive, live] = await Promise.all([
        fetchJSON("data/traffic.json?t=" + Date.now()).catch(() => []),
        fetchLiveTraffic()]);
      const seen = new Set();
      const liveTexts = new Set(live.map(x => x.text.replace(/\s+/g, "")));
      archive.forEach(x => { if (!liveTexts.has(x.text.replace(/\s+/g, ""))) x.old = true; });
      trafficCache = [...live, ...archive].filter(x => {
        const k = x.text.replace(/\s+/g, "");
        if (seen.has(k)) return false;
        seen.add(k); return true;
      });
      trafficAt = Date.now();
    }
    if (view.name !== "home" || !$("#trafficNews")) return;
    const filtered = trafficTab === "全部" ? trafficCache
      : trafficCache.filter(x => trafficRegion(x) === trafficTab);
    const list = trafficAll ? filtered : filtered.slice(0, 5);
    const tabs = ["全部", "港島", "九龍", "新界"].map(r =>
      `<button class="trafficTab${trafficTab === r ? " on" : ""}" data-ttab="${r}">${r}</button>`).join("");
    $("#trafficNews").innerHTML = `<div class="trafficTabs">${tabs}</div>` + (list.length
      ? list.map(x => `<div class="newsRow${!x.old && !/解封|恢復正常|完結/.test(x.text + (x.status || "")) ? " alert" : ""}"><div class="newsTitle" data-news>${esc(x.title || x.text.split(/[，。]/)[0])} ${x.old ? `(${esc(x.time)}) (${/解封|恢復正常/.test(x.text) ? "已解封" : "已完結"})` : x.time ? `(${esc(x.time)}${x.status ? " " + esc(x.status) : ""})` : /解封|恢復正常/.test(x.text) ? "(已解封)" : "(生效中)"}</div>${trafficAgo(x) ? `<div class="newsAgo">${trafficAgo(x)}</div>` : ""}<div class="newsText" hidden>${esc(x.text)}</div></div>`).join("") +
        (filtered.length > 5 && !trafficAll
          ? `<button class="row" id="trafficMore"><div class="dest">睇晒全部 ${filtered.length} 條</div><span class="chev">›</span></button>` : "")
      : `<p class="hint">暫時冇道路事故消息。</p>`) +
      `<button id="trafficRefresh" aria-label="更新交通消息"${trafficBusy ? ' class="spinning" disabled' : ""}><svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="#111" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 8.5A8 8 0 0 0 5.6 5.6"/><polyline points="20 3.5 19.7 8.7 14.5 8.4"/><path d="M4.5 15.5A8 8 0 0 0 18.4 18.4"/><polyline points="4 20.5 4.3 15.3 9.5 15.6"/></svg></button>`;
    document.querySelectorAll("[data-news]").forEach(t => t.onclick = () => {
      const b = t.parentElement.querySelector(".newsText"); b.hidden = !b.hidden; });
    document.querySelectorAll("[data-ttab]").forEach(b => b.onclick = () => {
      trafficTab = b.dataset.ttab; trafficAll = false; loadTrafficNews(); });
    const more = $("#trafficMore");
    if (more) more.onclick = () => { trafficAll = true; loadTrafficNews(); };
    $("#trafficRefresh").onclick = async e => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      btn.classList.add("spinning");
      trafficBusy = true;
      const t0 = Date.now();
      await Promise.all([loadTrafficNews(true),
        new Promise(r => setTimeout(r, 1200))]);
      trafficBusy = false;
      const b = $("#trafficRefresh");
      if (b) { b.disabled = false; b.classList.remove("spinning"); }
    };
  } catch {
    if ($("#trafficNews")) $("#trafficNews").innerHTML =
      `<p class="hint">攞唔到交通消息。</p>`;
  }
}
function renderFav() {
  $("#title").textContent = "收藏";
  const el = $("#view");
  el.innerHTML = `<div class="favBar">⚲ 收藏車站</div>` +
    (favourites.length ? favourites.map(favRowHTML).join("")
    : `<p class="hint">未有收藏。</p>`);
  bindFavRows(el);
  if (favourites.length) setPoll(pollFavs);
}

/* ---------- route search ---------- */
let searchQ = "";
function routeResults(q) {
  if (!q) return [];
  return allRoutes().filter(r => r.route.startsWith(q))
    .sort((a, b) => (a.route === q ? 0 : 1) - (b.route === q ? 0 : 1) ||
      a.route.localeCompare(b.route, "en", { numeric: true }) ||
      String(a.service_type ?? a.svc).localeCompare(String(b.service_type ?? b.svc), "en", { numeric: true }) ||
      a.bound.localeCompare(b.bound)).slice(0, 60);
}
function renderSearch() {
  $("#title").textContent = "搜尋";
  const el = $("#view");
  const results = routeResults(searchQ);
  const nextChars = new Set(allRoutes().filter(r => r.route.startsWith(searchQ) && r.route.length > searchQ.length)
    .map(r => r.route[searchQ.length]));
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")
    .filter(c => allRoutes().some(r => r.route.includes(c)))
    .sort((a, b) => (nextChars.has(b) ? 1 : 0) - (nextChars.has(a) ? 1 : 0));
  const keyBtn = c => `<button data-key="${c}" ${nextChars.has(c) ? "" : "disabled"}>${c}</button>`;
  el.innerHTML = `
    <div class="searchBox">${searchQ ? esc(searchQ) : `<span class="ph">輸入路線，例如 1A</span>`}
      ${searchQ ? `<button class="clear" id="clearQ">✕</button>` : ""}</div>
    <div id="results">${results.map(r => `
      <button class="row" data-route="${esc(r.co || "")}|${esc(r.route)}|${r.bound}|${r.service_type ?? r.svc}">
        <div class="routeNo">${esc(r.route)}</div>
        <div class="dest"><span class="to">往</span> <span class="name">${esc(r.dest_tc)}${r.co ? ` - ${CO_LABEL[r.co]}` : ""}</span>
        ${r.co ? `<div class="sub">${CO_LABEL[r.co]}（資料由DATA.GOV.HK提供）</div>`
          : r.service_type !== "1" ? `<div class="sub">由${esc(r.orig_tc)}開出</div>` : ""}</div>
        <span class="chev">›</span></button>`).join("") ||
      (searchQ ? `<p class="hint">無呢條路線</p>` : `<p class="hint">用下面鍵盤打路線號碼</p>`)}</div>
    <div class="keypadWrap"><div class="keypad">
      <div class="digits">${"123456789".split("").map(keyBtn).join("")}
        <button id="clearQ2">✕</button>${keyBtn("0")}<button id="backQ">⌫</button></div>
      <div class="lettersWrap"><button class="lettersArrow" id="lettersUp" aria-label="字母向上">▲</button>
        <div class="letters" id="lettersCol">${letters.map(keyBtn).join("")}</div>
        <button class="lettersArrow" id="lettersDown" aria-label="字母向下">▼</button></div>
    </div></div>`;
  el.querySelectorAll("[data-key]").forEach(b => b.onclick = () => { searchQ += b.dataset.key; renderSearch(); });
  const lc = $("#lettersCol");
  $("#lettersUp").onclick = () => lc.scrollBy({ top: -120, behavior: "smooth" });
  $("#lettersDown").onclick = () => lc.scrollBy({ top: 120, behavior: "smooth" });
  const clear = () => { searchQ = ""; renderSearch(); };
  if ($("#clearQ")) $("#clearQ").onclick = clear;
  $("#clearQ2").onclick = clear;
  $("#backQ").onclick = () => { searchQ = searchQ.slice(0, -1); renderSearch(); };
  el.querySelectorAll("[data-route]").forEach(b => b.onclick = () => {
    const [co, route, bound, svc] = b.dataset.route.split("|");
    const r = findRoute(co || undefined, route, bound, svc);
    recents = [{ co: co || undefined, route, bound, svc, dest: r.dest_tc },
      ...recents.filter(x => !((x.co || "") === co && x.route === route && x.bound === bound && x.svc === svc))].slice(0, 5);
    localStorage.setItem("recents", JSON.stringify(recents));
    go({ name: "route", co: co || undefined, route, bound, svc, tab: "search", back: { name: "search" } });
  });
}

/* ---------- route detail ---------- */
let map = null, mapKind = null, mapMarkers = [], routeLine = null, mapCollapsed = false, meMarker = null;
let routeCache = {}, mapRouteKey = null, markerByStop = {};
/* Official route geometry (TD FB_ROUTE_LINE via CSDI), generated into
   data/lines/ buckets; fetched lazily per route page, straight
   stop-to-stop line stays as fallback (incl. MTR feeder, which has no
   published geometry). */
let lineIndexPromise = null, lineBucketCache = {};
async function routeGeometry(rKey) {
  try {
    if (!lineIndexPromise)
      lineIndexPromise = fetchJSON("data/lines/index.json")
        .then(j => j.routes || {}).catch(() => ({}));
    const entry = (await lineIndexPromise)[rKey];
    if (!entry) return null;
    const [bucket, gkey] = entry;
    if (!lineBucketCache[bucket])
      lineBucketCache[bucket] = fetchJSON(
        `data/lines/bucket-${String(bucket).padStart(2, "0")}.json`)
        .catch(() => ({}));
    const segments = (await lineBucketCache[bucket])[gkey];
    return segments && segments.length
      ? segments.map(x => decodePolyline(x, 5)) : null;
  } catch { return null; }
}
let ctbStopCache = {};
async function routeStopList(co, route, bound, svc, info) {
  if (co === "MTR")
    return (info.mtrStops || []).map(([stop, name, lat, lon]) =>
      ({ stop, name, lat, long: lon, fare: info.fare }));
  if (co === "CTB") {
    const word = bound === "I" ? "inbound" : "outbound";
    const rs = (await fetchJSON(`${CTB_API}/route-stop/CTB/${route}/${word}`)).data
      .sort((a, b) => a.seq - b.seq);
    const fares = ctbFares[`${route}|${bound}`];
    const useFares = fares && fares.length === rs.length ? fares : null;
    return Promise.all(rs.map(async (x, i) => {
      if (!ctbStopCache[x.stop]) {
        try { ctbStopCache[x.stop] = (await fetchJSON(`${CTB_API}/stop/${x.stop}`)).data; }
        catch { ctbStopCache[x.stop] = { stop: x.stop, name_tc: x.stop }; }
      }
      const st = ctbStopCache[x.stop];
      return { stop: x.stop, name: st.name_tc, lat: +st.lat, long: +st.long,
        fare: useFares ? useFares[i] : null };
    }));
  }
  if (co === "NLB") {
    const j = await fetchJSON(`${NLB_API}/stop.php?action=list&routeId=${svc}`);
    return (j.stops || []).map(x => ({ stop: String(x.stopId), name: x.stopName_c,
      lat: +x.latitude, long: +x.longitude, fare: x.fare }));
  }
  const word = bound === "I" ? "inbound" : "outbound";
  const list = (await fetchJSON(`${API}/route-stop/${route}/${word}/${svc}`)).data
    .sort((a, b) => a.seq - b.seq);
  const seedRoute = seed.routes[`${route}|${bound}|${svc}`] || {};
  const codes = (seedRoute.c || "").split(","), fares = (seedRoute.f || "").split(",");
  return list.map((x, i) => {
    const st = stops.get(x.stop) || {};
    return { stop: x.stop, name: stopName(x.stop), lat: +st.lat, long: +st.long,
             code: codes[i] || stopCode(x.stop), fare: fares[i] };
  });
}
async function renderRoute() {
  const { co, route, bound, svc } = view;
  const info = findRoute(co, route, bound, svc) || {};
  $("#title").textContent = `${route} 往 ${info.dest_tc || ""}`;
  const el = $("#view");
  const rKey = `${co || ""}|${route}|${bound}|${svc}`;
  if (!routeCache[rKey]) el.innerHTML = `<p class="hint">載入中…</p>`;
  $("#swapBtn").onclick = () => {
    const same = allRoutes().filter(r => (r.co || "") === (co || "") && r.route === route);
    const other = same.find(r => r.bound !== bound && String(r.service_type ?? r.svc) === String(svc)) ||
      same.find(r => r.orig_tc === info.dest_tc && r.dest_tc === info.orig_tc) ||
      same.find(r => r.bound !== bound);
    if (other) go({ ...view, bound: other.bound, svc: other.service_type ?? other.svc, selStop: null });
    else toast("呢條線只有一個方向");
  };
  let list = routeCache[rKey];
  if (!list) {
    try { list = await routeStopList(co, route, bound, svc, info); routeCache[rKey] = list; }
    catch { el.innerHTML = `<p class="hint">攞唔到路線資料，請檢查網絡再試。</p>`; return; }
  }
  if (view.name !== "route") return;
  if (!list.length) { el.innerHTML = `<p class="hint">呢個方向暫時無車站資料。</p>`; return; }
  const sel = view.selStop || list[0].stop;
  const selItem = list.find(x => x.stop === sel) || list[0];
  const keepWrap = (map && mapKind === "route" && mapRouteKey === rKey && !mapCollapsed)
    ? el.querySelector(".mapWrap") : null;
  el.innerHTML = `
    <div class="mapWrap routeMapWrap" ${mapCollapsed ? "hidden" : ""}><div id="map"></div>
      <div class="mapBtns"><button id="fitBtn">顯示全條路線</button>
      <button id="centreBtn">◎ 所選車站</button></div></div>
    <div style="text-align:right;padding:6px 10px 0">
      <button id="mapToggle" style="color:#546e7a;font-weight:700">${mapCollapsed ? "顯示地圖" : "收起地圖"}</button></div>
    <div class="timeline">${list.map((s, i) => {
      const fav = { co, route, bound, svc, stop: s.stop };
      return `<div><button class="tstop ${s.stop === sel ? "sel" : ""}" data-stop="${s.stop}">
        <span class="dotCol"><span class="dot"></span>${i < list.length - 1 ? `<span class="line"></span>` : ""}</span>
        <span class="tmain"><span class="tname">${i + 1}. ${esc(s.name)}${s.code ? ` <span class="code">(${esc(s.code)})</span>` : ""}</span>
        ${s.fare && s.fare !== "0" && s.fare !== "0.0" ? `<div class="fare">車資: $${esc(s.fare)}</div>` : ""}
        ${s.stop === sel ? `<div class="etaFlex"><div class="etaRows" id="selEta"><div class="etaRow"><span class="rmk">載入中…</span></div></div>
          <button class="favChip ${isFav(fav) ? "on" : ""}" id="favChip">
          ${isFav(fav) ? "★ 已收藏" : "☆ 收藏"}</button></div>` : ""}
        </span></button></div>`;
    }).join("")}</div>`;
  if (keepWrap) el.querySelector(".mapWrap").replaceWith(keepWrap);
  el.querySelectorAll("[data-stop]").forEach(b => b.onclick = e => {
    if (e.target.id === "favChip") return;
    view.selStop = b.dataset.stop; renderRoute();
  });
  const chip = $("#favChip");
  if (chip) chip.onclick = e => {
    e.stopPropagation();
    toggleFav({ co, route, bound, svc, stop: sel, dest: info.dest_tc,
                stopName: selItem.name, code: selItem.code || "" });
  };
  $("#mapToggle").onclick = () => {
    mapCollapsed = !mapCollapsed;
    if (mapCollapsed && map) { map.remove(); map = null; mapRouteKey = null; }
    renderRoute();
  };
  if (!mapCollapsed && window.L) initMap(list, sel, rKey);
  const poll = async () => {
    const cell = $("#selEta"); if (!cell) return;
    try { cell.innerHTML = etaRowsHTML(await routeEta(sel, route, bound, svc, co)); }
    catch { if (cell.textContent.includes("載入中"))
      cell.innerHTML = `<div class="etaRow"><span class="rmk">攞唔到班次，自動再試…</span></div>`; }
  };
  setPoll(poll);
  const selEl = el.querySelector(".tstop.sel");
  if (selEl && view.selStop && !view._scrolled) { view._scrolled = true; selEl.scrollIntoView({ block: "center" }); }
}

/* Live location dot (route map only; nearby position is fixed on entry): watchPosition
   while that map is on screen; stops on leaving the view / hiding the app.
   Coordinates stay on the phone. Route map only starts watching if location
   permission is already granted, so no surprise prompt; tapping the locate
   button grants + starts it. */
let liveWatchId = null, liveLine = null, headingDeg = null, headingOn = false;
let journeyMe = null, journeyWatchId = null, journeySeq = 0;
let planJourneyLayer = null, planJourneyIdx = -1;
function meIcon() {
  return L.divIcon({ className: "meWrap", iconSize: [60, 60], iconAnchor: [30, 30],
    html: `<div class="meCone" style="transform:rotate(${headingDeg ?? 0}deg);opacity:${headingDeg === null ? 0 : 1}"></div><div class="meDot"></div>` });
}
function onHeading(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === "number") h = e.webkitCompassHeading;
  else if (e.absolute && typeof e.alpha === "number") h = 360 - e.alpha;
  if (h === null) return;
  const scr = (screen.orientation && screen.orientation.angle) || 0;
  h = (h + scr) % 360;
  if (headingDeg === null) headingDeg = h;
  else { // smooth, handling the 359->0 wrap
    let d = ((h - headingDeg + 540) % 360) - 180;
    headingDeg = (headingDeg + d * 0.25 + 360) % 360;
  }
  document.querySelectorAll(".meCone").forEach(el => {
    el.style.transform = `rotate(${headingDeg}deg)`; el.style.opacity = 1;
  });
}
function startHeading() {
  if (headingOn) return; headingOn = true;
  window.addEventListener("deviceorientationabsolute", onHeading);
  window.addEventListener("deviceorientation", onHeading);
}
function stopHeading() {
  headingOn = false;
  window.removeEventListener("deviceorientationabsolute", onHeading);
  window.removeEventListener("deviceorientation", onHeading);
}
function showMe(p) {
  userPos = p;
  if (!map || !window.L) return;
  if (meMarker && map.hasLayer(meMarker)) meMarker.setLatLng([p.lat, p.lon]);
  else meMarker = L.marker([p.lat, p.lon], { icon: meIcon(), interactive: false }).addTo(map)
      .bindTooltip("你", { permanent: true, direction: "top", interactive: false,
        className: "meLabel", offset: [0, -10] }).openTooltip();
  if (mapKind === "near" && liveLine) {
    const sel = nearbyList && nearbyList.find(x => x.key === nearbySel);
    if (sel && walkApplied && walkApplied.key === sel.key) {
      // Walking route already drawn: just move its start point with the
      // user; re-routing is throttled inside maybeWalkRoute (>30m moved).
      liveLine.setLatLngs([[p.lat, p.lon], ...walkApplied.pts.slice(1)]);
    } else if (sel) {
      liveLine.setLatLngs([[p.lat, p.lon], [+sel.lat, +sel.long]]);
      const dEl = $("#nearDist");
      if (dEl) dEl.textContent =
        `你同 ${nearbyLabel(sel)} 直線距離${fmtDist(haversine(p.lat, p.lon, +sel.lat, +sel.long))}`;
    }
    maybeWalkRoute();
  }
}
function startLiveLocation() {
  startHeading();
  if (liveWatchId !== null || !navigator.geolocation) return;
  liveWatchId = navigator.geolocation.watchPosition(
    pos => showMe({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
    () => {}, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
}
function stopLiveLocation() {
  stopHeading();
  if (liveWatchId !== null) { navigator.geolocation.clearWatch(liveWatchId); liveWatchId = null; }
}
async function maybeStartLiveLocation() {
  try {
    const st = await navigator.permissions.query({ name: "geolocation" });
    if (st.state === "granted") startLiveLocation();
  } catch { /* older browser: locate button still works */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { stopLiveLocation(); stopJourneyWatch(); }
  else if (view.name === "plan" && planJourneyIdx >= 0) startJourneyWatch();
  else if (view.name === "route") maybeStartLiveLocation();
});
function addLocateBtn(wrapSel) {
  const wrap = document.querySelector(wrapSel); if (!wrap) return;
  const b = document.createElement("button");
  b.className = "locateBtn"; b.innerHTML = "<span></span>"; b.title = "我喺邊"; b.setAttribute("aria-label", "定位我喺邊");
  b.onclick = () => {
    const go = p => {
      if (mapKind === "near") { recalcNearby(p); return; }
      showMe(p); startLiveLocation();
      map.panTo([p.lat, p.lon], { animate: true }); };
    if (!navigator.geolocation) return;
    b.classList.add("busy");
    navigator.geolocation.getCurrentPosition(pos => {
      b.classList.remove("busy");
      go({ lat: pos.coords.latitude, lon: pos.coords.longitude });
    }, () => { b.classList.remove("busy"); }, { timeout: 15000, maximumAge: 0, enableHighAccuracy: true });
  };
  wrap.appendChild(b);
}
/* ---------- JTI journey-time dots (路況) on every map ----------
   TD Journey Time Indicators: Journeytimev2.xml (CORS *), updated
   every 2 min. XML carries only codes, so location names/coords
   (HK1980 in the dataspec, converted to WGS84) and destination
   names are hardcoded from the DATA.GOV.HK JTIS dataspec (tc).
   Dots sit in their own pane below stop markers; colour is the
   worst (reddest) destination at that location. Default on,
   toggle remembered per phone. Silent on fetch failure. */
const JTI_LOC = {
  H1: ["告士打道東行近稅務大樓", 22.279312, 114.172102],
  H2: ["堅拿道天橋北行近香港仔隧道出口", 22.271588, 114.180185],
  H3: ["東區走廊西行近城市花園", 22.292019, 114.193870],
  H4: ["黃泥涌道北行近皇后大道東", 22.274820, 114.179480],
  H5: ["興發街北行近維多利亞公園", 22.283130, 114.191170],
  H6: ["淺水灣道北行近香島道", 22.236780, 114.190800],
  H7: ["黃竹坑道北行近香港鄉村俱樂部", 22.245780, 114.178420],
  H8: ["黃竹坑道東行近香港仔運動場", 22.250500, 114.171080],
  H9: ["鴨脷洲橋道北行近黃竹坑道", 22.246130, 114.160170],
  H11: ["東區走廊西行近鯉景灣", 22.285236, 114.221347],
  K01: ["渡船街南行近富榮花園", 22.315045, 114.166786],
  K02: ["加士居道東行近香港理工大學", 22.305896, 114.178475],
  K03: ["窩打老道南行近九龍醫院", 22.324182, 114.178378],
  K04: ["公主道南行近愛民邨", 22.313311, 114.176932],
  K05: ["啟福道北行近油站", 22.319903, 114.206732],
  K06: ["漆咸道北南行近佛光街遊樂場", 22.309177, 114.184084],
  K07: ["西九龍公路西行近港鐵南昌站", 22.327028, 114.152549],
  K08: ["啟祥道西行近九龍灣消防總局", 22.325127, 114.205410],
  N01: ["洪天路南行近洪志路", 22.435550, 114.000730],
  N02: ["朗天路南行近柏麗豪園", 22.440490, 114.016140],
  N03: ["元朗公路東行近十八鄉交匯處", 22.434100, 114.030926],
  N05: ["大埔公路東行近廣福邨", 22.446220, 114.174780],
  N06: ["青沙公路西行近城門河道", 22.376910, 114.177960],
  N07: ["福民路北行近普通道", 22.383504, 114.271400],
  N08: ["寶順路南行近頌明苑", 22.319046, 114.262658],
  N09: ["環保大道西行近香港單車館", 22.314100, 114.262680],
  N10: ["寶康路南行近九巴將軍澳車廠", 22.316100, 114.257980],
  N11: ["寶邑路西行近調景嶺體育館", 22.305890, 114.256790],
  N12: ["寶順路南行近調景嶺體育館", 22.306750, 114.255840],
  N13: ["翠嶺路東行近調景嶺體育館", 22.305540, 114.254980],
  SJ1: ["大埔公路南行近沙田馬場", 22.404797, 114.207348],
  SJ2: ["大老山隧道公路南行近石門", 22.389758, 114.210594],
  SJ3: ["吐露港公路南行近科學園", 22.426976, 114.206973],
  SJ4: ["新田公路南行近錦綉花園", 22.464107, 114.053710],
  SJ5: ["屯門公路南行近井財街", 22.401076, 113.977227],
};
const JTI_DEST = {
  CH: "紅磡海底隧道", EH: "東區海底隧道", WH: "西區海底隧道",
  ABT: "灣仔經香港仔隧道", WNCG: "灣仔經黃泥涌峽道", PFL: "中區經薄扶林道",
  ACTT: "機場經三號幹線", TMCLK: "機場經屯門赤鱲角隧道", ATL: "機場經大欖隧道",
  ATSCA: "機場經八號幹線", SSCPR: "上水經青山公路", SSYLH: "上水經九號幹線",
  LRT: "九龍（中）經獅子山隧道", SMT: "荃灣經城門隧道", TCT: "九龍（東）經大老山隧道",
  TKTL: "汀九經大欖隧道", TKTM: "汀九經屯門公路", TLH: "沙田經吐露港公路",
  TPR: "沙田經大埔公路", KTPR: "九龍經大埔公路", TSCA: "九龍（西）經八號幹線",
  TWCP: "荃灣（西）經青山公路", TWTM: "荃灣（西）經屯門公路",
  CWBR: "九龍經清水灣道", MOS: "九龍經二號幹線",
  TKOLTT: "九龍經將軍澳藍田隧道", TKOT: "九龍經將軍澳隧道",
};
const JTI_COLOUR = { 1: "#d9232e", 2: "#f2a900", 3: "#2e9e5b" };
let jtiOn = localStorage.getItem("jtiOn") !== "0";
let jtiCache = { at: 0, rows: null, promise: null };
function loadJti() {
  if (jtiCache.rows && Date.now() - jtiCache.at < 120000)
    return Promise.resolve(jtiCache.rows);
  if (jtiCache.promise) return jtiCache.promise;
  jtiCache.promise = fetch("https://resource.data.one.gov.hk/td/jss/Journeytimev2.xml",
      { signal: AbortSignal.timeout(10000) })
    .then(r => r.text())
    .then(xml => {
      const doc = new DOMParser().parseFromString(xml, "text/xml");
      const rows = [];
      for (const e of doc.querySelectorAll("jtis_journey_time")) {
        const get = tag => e.querySelector(tag)?.textContent.trim() || "";
        const loc = get("LOCATION_ID"), type = +get("JOURNEY_TYPE");
        const data = +get("JOURNEY_DATA"), colour = +get("COLOUR_ID");
        if (!JTI_LOC[loc]) continue;
        if (type === 1 && data >= 0 && JTI_COLOUR[colour])
          rows.push({ loc, dest: get("DESTINATION_ID"), mins: data,
            colour, at: get("CAPTURE_DATE") });
        else if (type === 2 && (data === 1 || data === 3))
          rows.push({ loc, dest: get("DESTINATION_ID"), mins: null,
            note: data === 1 ? "交通擠塞" : "隧道封閉", colour: 1,
            at: get("CAPTURE_DATE") });
      }
      jtiCache = { at: Date.now(), rows, promise: null };
      return rows;
    })
    .catch(() => { jtiCache.promise = null; return jtiCache.rows || []; });
  return jtiCache.promise;
}
function addJtiLayer(m, wrapSel) {
  if (!m || !window.L) return;
  if (!m.getPane("jtiPane")) m.createPane("jtiPane").style.zIndex = 350;
  const layer = L.layerGroup().addTo(m);
  const wrap = document.querySelector(wrapSel);
  let btn = null;
  const paintBtn = () => {
    if (!btn) return;
    btn.classList.toggle("off", !jtiOn);
    btn.setAttribute("aria-pressed", jtiOn ? "true" : "false");
  };
  const render = () => {
    layer.clearLayers();
    if (!jtiOn) return;
    loadJti().then(rows => {
      if (!jtiOn || !m.getContainer()?.isConnected) return;
      const byLoc = new Map();
      for (const r of rows) {
        if (!byLoc.has(r.loc)) byLoc.set(r.loc, []);
        byLoc.get(r.loc).push(r);
      }
      for (const [loc, list] of byLoc) {
        const [name, lat, lon] = JTI_LOC[loc];
        const worst = Math.min(...list.map(r => r.colour));
        const at = (list[0].at || "").slice(11, 16);
        const html = `<div class="jtiPopup"><b>${esc(name)}</b>` +
          list.map(r => `<div><span class="jtiDot" style="background:${JTI_COLOUR[r.colour]}"></span>` +
            `${esc(JTI_DEST[r.dest] || r.dest)}：${r.mins != null ? r.mins + " 分鐘" : esc(r.note)}</div>`).join("") +
          (at ? `<div class="jtiAt">行車時間更新於 ${esc(at)}</div>` : "") + `</div>`;
        L.circleMarker([lat, lon], { pane: "jtiPane", radius: 7, weight: 2, bubblingMouseEvents: false,
          color: "#fff", fillColor: JTI_COLOUR[worst], fillOpacity: 0.9 })
          .bindPopup(html).addTo(layer);
      }
    }).catch(() => {});
  };
  if (wrap) {
    wrap.querySelector(".jtiBtn")?.remove();
    btn = document.createElement("button");
    btn.className = "jtiBtn"; btn.textContent = "路況";
    btn.title = "行車時間顯示器"; btn.setAttribute("aria-label", "顯示或隱藏路況");
    btn.onclick = () => {
      jtiOn = !jtiOn;
      try { localStorage.setItem("jtiOn", jtiOn ? "1" : "0"); } catch {}
      paintBtn(); render();
    };
    wrap.appendChild(btn);
    paintBtn();
  }
  render();
}
let savedZoom = null;
function initMap(list, sel, rKey) {
  const byStop = Object.fromEntries(list.map(s => [s.stop, s]));
  const selItem = byStop[sel];
  const label = s => s.name + (s.code ? ` (${s.code})` : "");
  if (map && mapKind === "route" && mapRouteKey === rKey && document.contains(map.getContainer())) {
    // Same route: keep the live map, just move smoothly to the new stop.
    for (const [stopId, m] of Object.entries(markerByStop)) {
      const on = stopId === sel;
      m.setStyle({ radius: on ? 9 : 5, color: on ? "#d9232e" : "#78909c",
        fillColor: on ? "#d9232e" : "#fff" });
      m.unbindTooltip();
      if (on && byStop[stopId]) m.bindTooltip(esc(label(byStop[stopId])),
        { permanent: true, direction: "top", interactive: false, className: "stopLabel", offset: [0, -10] }).openTooltip();
    }
    if (selItem && isFinite(selItem.lat)) map.panTo([selItem.lat, selItem.long],
      { animate: true, duration: 0.7, easeLinearity: 0.25 });
    $("#fitBtn").onclick = () => map.fitBounds(routeLine.getBounds(), { padding: [20, 20] });
    $("#centreBtn").onclick = () => { if (selItem) map.panTo([selItem.lat, selItem.long], { animate: true, duration: 0.7 }); };
    maybeStartLiveLocation();
    return;
  }
  if (map) { if (mapKind === "route") savedZoom = map.getZoom(); map.remove(); map = null; }
  mapKind = "route"; mapRouteKey = rKey; meMarker = null; markerByStop = {};
  map = L.map("map", { attributionControl: true });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap contributors｜路線線形：運輸署經 CSDI｜行車時間：運輸署經 DATA.GOV.HK" }).addTo(map);
  const pts = list.filter(s => isFinite(s.lat) && isFinite(s.long)).map(s => [s.lat, s.long]);
  routeLine = L.polyline(pts, { color: "#d9232e", weight: 4 }).addTo(map);
  routeGeometry(rKey).then(segments => {
    if (!segments || !map || mapKind !== "route" || mapRouteKey !== rKey) return;
    const line = L.featureGroup(segments.map(seg =>
      L.polyline(seg, { color: "#d9232e", weight: 4 }))).addTo(map);
    map.removeLayer(routeLine);
    routeLine = line;
  });
  mapMarkers = list.map(s => {
    if (!isFinite(s.lat)) return null;
    const m = L.circleMarker([s.lat, s.long], {
      radius: s.stop === sel ? 9 : 5,
      color: s.stop === sel ? "#d9232e" : "#78909c",
      fillColor: s.stop === sel ? "#d9232e" : "#fff", fillOpacity: 1, weight: 2 }).addTo(map);
    if (s.stop === sel) m.bindTooltip(esc(label(s)),
      { permanent: true, direction: "top", interactive: false, className: "stopLabel", offset: [0, -10] }).openTooltip();
    m.on("click", () => { view.selStop = s.stop; renderRoute(); });
    markerByStop[s.stop] = m;
    return m;
  });
  if (selItem && isFinite(selItem.lat)) map.setView([selItem.lat, selItem.long], savedZoom || 17);
  else if (pts.length) map.fitBounds(routeLine.getBounds());
  $("#fitBtn").onclick = () => map.fitBounds(routeLine.getBounds(), { padding: [20, 20] });
  $("#centreBtn").onclick = () => { if (selItem) map.panTo([selItem.lat, selItem.long], { animate: true }); };
  addLocateBtn(".mapWrap");
  addJtiLayer(map, ".mapWrap");
  maybeStartLiveLocation();
}

/* ---------- nearby + stop search ---------- */
let nearbyMode = "near", nearbyList = null, nearbySel = null, gpsError = "", userPos = null, nearMapView = null;
let codeQ = "", nameQ = "", nameMode = false;
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, p = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * p / 2) ** 2 +
    Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin((lon2 - lon1) * p / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function segHTML() {
  return `<div class="seg">
    <button id="segNear" class="${nearbyMode === "near" ? "active" : ""}">鄰近車站</button>
    <button id="segSearch" class="${nearbyMode === "search" ? "active" : ""}">車站搜尋</button></div>`;
}
function bindSeg(el) {
  $("#segNear").onclick = () => { nearbyMode = "near"; renderNearby(); };
  $("#segSearch").onclick = () => { nearbyMode = "search"; renderNearby(); };
}
/* Non-KMB stops (MTR feeder / CTB / NLB) have no pole code and the same
   physical stop can appear once per route/operator at near-identical
   coords: merge same name + ~100m coords into one chip carrying every
   {co, stop} id, so all its routes show together. Keys are namespaced
   by operator because stop ids collide across operators. */
function mergeExtraStops(list) {
  const merged = new Map();
  for (const s of list) {
    const k = `${s.name_tc}|${(+s.lat).toFixed(3)}|${(+s.long).toFixed(3)}`;
    if (!merged.has(k))
      merged.set(k, { key: "X|" + k, stop: s.stop, name_tc: s.name_tc,
        lat: s.lat, long: s.long, co: s.co, ids: [] });
    const e = merged.get(k);
    if (!e.ids.some(x => x.co === s.co && x.stop === s.stop))
      e.ids.push({ co: s.co, stop: s.stop });
  }
  return [...merged.values()];
}
if (typeof module !== "undefined" && module.exports) {
  module.exports.mergeExtraStops = mergeExtraStops;
}
const nearbyLabel = s => s.co ? s.name_tc : (stopCode(s.stop) || s.name_tc);
function nearestStops(lat, lon) {
  const extra = [...mtrStops.values()];
  for (const [k, [name, slat, slon]] of Object.entries(ctbNlb.stops || {})) {
    const [co, stop] = k.split("|");
    extra.push({ stop, name_tc: name, lat: slat, long: slon, co });
  }
  return [...[...stops.values()].map(s => ({ ...s, key: "KMB|" + s.stop })),
          ...mergeExtraStops(extra)]
    .map(s => ({ ...s, dist: haversine(lat, lon, +s.lat, +s.long) }))
    .sort((a, b) => a.dist - b.dist).slice(0, 15);
}
const nearbyChipsHTML = () => nearbyList.map(s =>
  `<button data-chip="${esc(s.key)}" class="${s.key === nearbySel ? "active" : ""}">${esc(nearbyLabel(s))}</button>`).join("");
function bindNearbyChips(el) {
  el.querySelectorAll("[data-chip]").forEach(b => b.onclick = () => {
    nearbySel = b.dataset.chip; renderNearby();
  });
}
function renderNearby() {
  $("#title").textContent = "鄰近";
  if (nearbyMode === "search") return renderStopSearch();
  const el = $("#view");
  if (!nearbyList && !gpsError) {
    el.innerHTML = segHTML() + `<p class="hint">定位緊…</p>`; bindSeg(el);
    if (!navigator.geolocation) { gpsError = "呢部機唔支援定位"; renderNearby(); return; }
    const onPos = pos => {
      // Coordinates stay on this phone: nearest stops computed locally.
      const { latitude: lat, longitude: lon } = pos.coords;
      userPos = { lat, lon };
      nearbyList = nearestStops(lat, lon);
      if (!nearbyList.some(s => s.key === nearbySel)) nearbySel = nearbyList[0] && nearbyList[0].key;
      if (view.name === "nearby") renderNearby();
    };
    const onErr = err => {
      gpsError = err.code === 1
        ? "未有定位權限。手機設定 → 應用程式 → Chrome → 權限 → 位置 → 僅在使用時允許＋精確位置；再開 Chrome → ⋮ → 設定 → 網站設定 → 位置，確認無封鎖呢個網站。改完返嚟再試。"
        : err.code === 3
          ? "定位逾時（室內訊號弱）。去近窗邊或者室外再試，或者用車站搜尋打編號（例如 MK900）。"
          : "攞唔到定位，可以用車站搜尋打編號（例如 MK900）。";
      if (view.name === "nearby") renderNearby();
    };
    navigator.geolocation.getCurrentPosition(onPos, err => {
      if (err.code === 1) return onErr(err);
      // Second try: high accuracy, longer wait (indoor first fix can be slow)
      navigator.geolocation.getCurrentPosition(onPos, onErr,
        { timeout: 25000, maximumAge: 0, enableHighAccuracy: true });
    }, { timeout: 12000, maximumAge: 0 });
    return;
  }
  el.innerHTML = segHTML() + (gpsError
    ? `<p class="hint">${esc(gpsError)}<br><button class="removeBtn" id="retryGps">再試定位</button></p>`
    : `<div class="chips" id="nearChips">${nearbyChipsHTML()}</div>
       <div class="mapWrap"><div id="nearMap"></div></div>
       <div id="nearDist" class="nearDist"></div>
       <div id="stopList"></div>`);
  bindSeg(el);
  if (gpsError) { $("#retryGps").onclick = () => { gpsError = ""; nearbyList = null; nearMapView = null; walkLast = null; renderNearby(); }; return; }
  bindNearbyChips(el);
  initNearMap();
  const selStop = nearbyList.find(s => s.key === nearbySel);
  renderStopList($("#stopList"), selStop);
}
/* Walking route to the selected nearby stop (OSRM foot routing on
   OpenStreetMap data). Coordinates go to routing.openstreetmap.de only
   while the nearby page is open with a selected stop. Throttled: a new
   request only when the selected stop changes or the user has moved
   >30m from the last routed position; results cached by rounded
   coords + stop key, stale responses ignored. Straight dashed line +
   straight-line distance stay as the loading/error fallback. */
let walkCache = new Map(), walkApplied = null, walkLast = null,
    walkSeq = 0, walkAbort = null;
const walkText = (sel, dist) =>
  `行去 ${nearbyLabel(sel)} ${fmtDist(dist)}，約 ${Math.max(1, Math.round(dist / 80))} 分鐘`;
function applyWalk(sel, route) {
  walkApplied = { key: sel.key, pts: route.pts, dist: route.dist };
  if (liveLine && mapKind === "near") {
    liveLine.setStyle({ color: "#1a73e8", weight: 4, dashArray: null, opacity: 0.9 });
    liveLine.setLatLngs(userPos ? [[userPos.lat, userPos.lon], ...route.pts.slice(1)] : route.pts);
  }
  const dEl = $("#nearDist");
  if (dEl) dEl.textContent = walkText(sel, route.dist);
}
function maybeWalkRoute() {
  if (view.name !== "nearby" || nearbyMode !== "near" || mapKind !== "near" ||
      !liveLine || !userPos || !nearbyList) return;
  const sel = nearbyList.find(x => x.key === nearbySel);
  if (!sel) return;
  if (walkLast && walkLast.key === sel.key &&
      haversine(userPos.lat, userPos.lon, walkLast.lat, walkLast.lon) <= 30) return;
  const from = { lat: userPos.lat, lon: userPos.lon };
  walkLast = { key: sel.key, lat: from.lat, lon: from.lon };
  const cacheKey = `${sel.key}|${from.lat.toFixed(4)},${from.lon.toFixed(4)}`;
  const hit = walkCache.get(cacheKey);
  if (hit) { applyWalk(sel, hit); return; }
  const seq = ++walkSeq;
  if (walkAbort) walkAbort.abort();
  walkAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
  const url = "https://routing.openstreetmap.de/routed-foot/route/v1/driving/" +
    `${from.lon},${from.lat};${+sel.long},${+sel.lat}?overview=full&geometries=geojson`;
  fetch(url, walkAbort ? { signal: walkAbort.signal } : undefined)
    .then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(j => {
      const route = j && j.routes && j.routes[0];
      const coords = route && route.geometry && route.geometry.coordinates;
      if (!coords || coords.length < 2 || !isFinite(route.distance)) return;
      const entry = { pts: coords.map(c => [c[1], c[0]]), dist: route.distance };
      walkCache.set(cacheKey, entry);
      if (walkCache.size > 50) walkCache.delete(walkCache.keys().next().value);
      // Ignore if selection/page moved on while fetching.
      if (seq !== walkSeq || view.name !== "nearby" || nearbySel !== sel.key) return;
      applyWalk(sel, entry);
    })
    .catch(() => { /* keep straight dashed line + straight distance */ });
}
function fmtDist(m) { return m < 1000 ? `約 ${Math.round(m / 10) * 10} 米` : `約 ${(m / 1000).toFixed(1)} 公里`; }
let nearMarkerLayers = [];
function drawNearMarkers() {
  if (!map || !window.L) return;
  nearMarkerLayers.forEach(m => map.removeLayer(m));
  nearMarkerLayers = [];
  nearbyList.slice(0, 10).forEach(s => {
    const p = [+s.lat, +s.long];
    const isSel = s.key === nearbySel;
    const m = L.circleMarker(p, { radius: isSel ? 9 : 6,
      color: isSel ? "#d9232e" : "#5f7a89", weight: 2,
      fillColor: isSel ? "#d9232e" : "#fff", fillOpacity: 1 }).addTo(map);
    m.bindTooltip(esc(nearbyLabel(s)),
      { permanent: true, direction: "top", interactive: false,
        className: isSel ? "nearLabel sel" : "nearLabel", offset: [0, -8] }).openTooltip();
    const hit = L.circleMarker(p, { radius: 20, stroke: false,
      fillColor: "#000", fillOpacity: 0 }).addTo(map);
    hit.on("click", () => { nearbySel = s.key; renderNearby(); });
    m.on("click", () => { nearbySel = s.key; renderNearby(); });
    nearMarkerLayers.push(m, hit);
  });
}
/* Locate button on nearby: recalculate nearest stops in place around
   the fresh position — no full-page rebuild/flash. Selection kept if
   still in the nearest 15, otherwise reset to the nearest stop. */
function recalcNearby(p) {
  const prevSel = nearbySel;
  userPos = p;
  nearbyList = nearestStops(p.lat, p.lon);
  if (!nearbyList.some(s => s.key === nearbySel))
    nearbySel = nearbyList[0] && nearbyList[0].key;
  const sel = nearbyList.find(s => s.key === nearbySel);
  const chips = $("#nearChips");
  if (chips) { chips.innerHTML = nearbyChipsHTML(); bindNearbyChips(chips);
    const act = chips.querySelector(".active");
    if (act) chips.scrollLeft = Math.max(0, act.offsetLeft - 12); }
  if (map && mapKind === "near" && window.L) {
    if (meMarker) meMarker.setLatLng([p.lat, p.lon]);
    drawNearMarkers();
    if (sel) {
      const sp = [+sel.lat, +sel.long];
      const reuseWalk = walkApplied && walkApplied.key === sel.key && walkLast &&
        haversine(p.lat, p.lon, walkLast.lat, walkLast.lon) <= 30;
      if (!liveLine)
        liveLine = L.polyline([[p.lat, p.lon], sp],
          { color: "#1a73e8", weight: 3, dashArray: "6 6" }).addTo(map);
      if (reuseWalk) applyWalk(sel, walkApplied);
      else {
        walkApplied = null; walkLast = null;
        liveLine.setStyle({ color: "#1a73e8", weight: 3, dashArray: "6 6", opacity: 1 });
        liveLine.setLatLngs([[p.lat, p.lon], sp]);
        const dEl = $("#nearDist");
        if (dEl) dEl.textContent = `你同 ${nearbyLabel(sel)} 直線距離${fmtDist(sel.dist)}`;
        maybeWalkRoute();
      }
    }
    map.setView([p.lat, p.lon], Math.max(map.getZoom() || 17, 15), { animate: true });
  }
  if (sel && nearbySel !== prevSel) renderStopList($("#stopList"), sel);
}
function initNearMap() {
  const sel = nearbyList.find(s => s.key === nearbySel);
  const dEl = $("#nearDist");
  if (sel && dEl) dEl.textContent = `你同 ${nearbyLabel(sel)} 直線距離${fmtDist(sel.dist)}`;
  if (!window.L || !userPos) return;
  if (map) { if (mapKind === "near") nearMapView = { center: map.getCenter(), zoom: map.getZoom() }; map.remove(); map = null; }
  mapKind = "near"; meMarker = null; nearMarkerLayers = []; liveLine = null;
  map = L.map("nearMap", { attributionControl: true });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap contributors｜行車時間：運輸署經 DATA.GOV.HK" }).addTo(map);
  const me = [userPos.lat, userPos.lon];
  meMarker = L.marker(me, { icon: meIcon(), interactive: false }).addTo(map)
    .bindTooltip("你", { permanent: true, direction: "top", interactive: false, className: "meLabel", offset: [0, -10] }).openTooltip();
  drawNearMarkers();
  if (sel) {
    const p = [+sel.lat, +sel.long];
    liveLine = L.polyline([me, p], { color: "#1a73e8", weight: 3, dashArray: "6 6" }).addTo(map);
    // Same stop + near-enough position as last route: reuse it at once
    // instead of flashing the straight line; otherwise fetch (throttled).
    if (walkApplied && walkApplied.key === sel.key && walkLast &&
        haversine(userPos.lat, userPos.lon, walkLast.lat, walkLast.lon) <= 30)
      applyWalk(sel, walkApplied);
    else { walkApplied = null; maybeWalkRoute(); }
  }
  if (nearMapView) map.setView(nearMapView.center, nearMapView.zoom);
  else map.setView(me, 17); // centre on user, stops around
  map.on("moveend zoomend", () => { nearMapView = { center: map.getCenter(), zoom: map.getZoom() }; });
  addLocateBtn(".mapWrap");
  addJtiLayer(map, ".mapWrap");
  startHeading(); // nearby: position fixed on entry/refresh, no auto-update
}
async function renderStopList(container, sel) {
  if (!container || !sel) return;
  // Nearby entries are objects (KMB or merged non-KMB); stop search
  // passes a plain KMB stop id.
  if (typeof sel === "object" && sel.ids) return renderExtraStopList(container, sel);
  const stopId = typeof sel === "object" ? sel.stop : sel;
  container.innerHTML = `<div class="stopBar">${esc(stopLabel(stopId))}</div><p class="hint">載入中…</p>`;
  const poll = async () => {
    const j = await fetchJSON(`${API}/stop-eta/${stopId}`);
    const groups = new Map();
    for (const raw of j.data || []) {
      const k = [raw.route, raw.dir, raw.dest_tc].join("|");
      if (!groups.has(k)) groups.set(k, { route: raw.route, dir: raw.dir,
        svc: String(raw.service_type), dest: raw.dest_tc, items: [] });
      if (raw.eta) groups.get(k).items.push({ ts: Date.parse(raw.eta),
        scheduled: /原定|預定|Scheduled/.test(raw.rmk_tc + raw.rmk_en) });
    }
    const now = Date.now();
    const rows = [...groups.values()].map(g => ({ ...g, items: mergeEtas(g.items, now).slice(0, 3) }))
      .sort((a, b) => (a.items[0]?.ts ?? 1e15) - (b.items[0]?.ts ?? 1e15) ||
        a.route.localeCompare(b.route, "en", { numeric: true }));
    container.innerHTML = `<div class="stopBar">${esc(stopLabel(stopId))}</div>` +
      (rows.length ? rows.map(g => {
        const f = { route: g.route, bound: g.dir, svc: g.svc, stop: stopId,
                    dest: g.dest, stopName: stopName(stopId), code: stopCode(stopId) };
        return `<div class="row ${g.items.length ? "" : "grey"}">
          <div class="routeNo">${esc(g.route)}</div>
          <div class="dest"><span class="to">往</span> <span class="name">${esc(g.dest)}</span>
            <div><button class="favBtn ${isFav(f) ? "on" : ""}" data-fav='${esc(JSON.stringify(f))}'>
              ${isFav(f) ? "★ 已收藏" : "☆ 收藏"}</button></div></div>
          ${bigMinsHTML(g.items)}</div>`;
      }).join("") : `<p class="hint">暫時沒有班次資料</p>`);
    container.querySelectorAll("[data-fav]").forEach(b => b.onclick = () => toggleFav(JSON.parse(b.dataset.fav)));
    container.querySelectorAll(".row").forEach((r, i) => r.onclick = e => {
      if (e.target.closest("[data-fav]")) return;
      const g = rows[i];
      go({ name: "route", route: g.route, bound: g.dir, svc: g.svc, selStop: stopId,
           tab: "nearby", back: { name: "nearby" } });
    });
  };
  setPoll(poll);
}
async function renderExtraStopList(container, entry) {
  const name = entry.name_tc;
  container.innerHTML = `<div class="stopBar">${esc(name)}</div><p class="hint">載入中…</p>`;
  // Every route serving any of the merged stop ids, one row per
  // operator+route+direction, keeping that route's own stop id for
  // ETA / favourites / route-page preselection.
  const serving = [], seen = new Set();
  const add = (co, route, bound, svc, dest, stopId) => {
    const k = [co, route, bound, svc].join("|");
    if (seen.has(k)) return; seen.add(k);
    serving.push({ co, route, bound, svc, dest_tc: dest, stopId });
  };
  for (const { co, stop } of entry.ids) {
    if (co === "MTR") {
      for (const r of extraRoutes)
        if (r.co === "MTR" && r.mtrStops.some(x => x[0] === stop))
          add("MTR", r.route, r.bound, r.svc, r.dest_tc, stop);
    } else {
      for (const r of ctbNlb.routes || [])
        if (r.co === co && r.stops.includes(stop))
          add(co, r.route, r.bound, r.svc, r.dest, stop);
    }
  }
  let polling = false;
  const poll = async () => {
    // Busy CTB stops can have 60+ routes, each its own ETA request:
    // never let 5s polls pile up on top of each other.
    if (polling) return; polling = true;
    const rows = await Promise.all(serving.map(async r => ({
      r, items: await routeEta(r.stopId, r.route, r.bound, r.svc, r.co).catch(() => []) })))
      .finally(() => polling = false);
    rows.sort((a, b) => (a.items[0]?.ts ?? 1e15) - (b.items[0]?.ts ?? 1e15) ||
      a.r.route.localeCompare(b.r.route, "en", { numeric: true }));
    container.innerHTML = `<div class="stopBar">${esc(name)}</div>` +
      (rows.length ? rows.map(({ r, items }) => {
        const f = { co: r.co, route: r.route, bound: r.bound, svc: r.svc, stop: r.stopId,
                    dest: r.dest_tc, stopName: name, code: "" };
        return `<div class="row ${items.length ? "" : "grey"}">
          <div class="routeNo">${esc(r.route)}</div>
          <div class="dest"><span class="to">往</span> <span class="name">${esc(r.dest_tc)} - ${CO_LABEL[r.co]}</span>
            <div><button class="favBtn ${isFav(f) ? "on" : ""}" data-fav='${esc(JSON.stringify(f))}'>
              ${isFav(f) ? "★ 已收藏" : "☆ 收藏"}</button></div></div>
          ${bigMinsHTML(items)}</div>`;
      }).join("") : `<p class="hint">暫時沒有班次資料</p>`);
    container.querySelectorAll("[data-fav]").forEach(b => b.onclick = () => toggleFav(JSON.parse(b.dataset.fav)));
    container.querySelectorAll(".row").forEach((row, i) => row.onclick = e => {
      if (e.target.closest("[data-fav]")) return;
      const r = rows[i].r;
      go({ name: "route", co: r.co, route: r.route, bound: r.bound, svc: r.svc,
           selStop: r.stopId, tab: "nearby", back: { name: "nearby" } });
    });
  };
  setPoll(poll);
}
function codeNextChars(prefix) {
  const next = new Set();
  for (const code of Object.values(seed.stops))
    if (code.startsWith(prefix) && code.length > prefix.length) next.add(code[prefix.length]);
  return next;
}
function stopSearchResults() {
  if (nameMode && nameQ) {
    return [...stops.values()].filter(s => s.name_tc.includes(nameQ)).slice(0, 50);
  }
  if (!codeQ) return [];
  return Object.entries(seed.stops)
    .filter(([, code]) => code.startsWith(codeQ))
    .map(([id, code]) => ({ ...stops.get(id), stop: id, code }))
    .filter(s => s.name_tc)
    .sort((a, b) => a.code.localeCompare(b.code)).slice(0, 50);
}
function renderStopSearch() {
  $("#title").textContent = "鄰近";
  const el = $("#view");
  const results = stopSearchResults();
  const next = codeNextChars(codeQ);
  let pad;
  if (nameMode) {
    pad = `<input class="nameInput" id="nameInput" placeholder="打站名一部分，例如 旺角" value="${esc(nameQ)}">
           <p class="hint"><button class="removeBtn" id="toCode">用編號搜尋</button></p>`;
  } else if (codeQ.length < 2) {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    pad = `<div class="keypadWrap"><div class="codeDisplay">請輸入車站號碼<b>${esc(codeQ) || "&nbsp;"}</b></div>
      <div class="letterPad">
      ${letters.map(c => `<button data-key="${c}" ${next.has(c) ? "" : "disabled"}>${c}</button>`).join("")}
      <button class="wide" id="backQ">⌫</button></div></div>
      <p class="hint"><button class="removeBtn" id="toName">用站名搜尋</button></p>`;
  } else {
    pad = `<div class="keypadWrap"><div class="codeDisplay">請輸入車站號碼<b>${esc(codeQ)}</b></div>
      <div class="keypad"><div class="digits">
      ${"123456789".split("").map(c =>
        `<button data-key="${c}" ${next.has(c) && codeQ.length < 5 ? "" : "disabled"}>${c}</button>`).join("")}
      <button id="clearQ">✕</button>
      <button data-key="0" ${next.has("0") && codeQ.length < 5 ? "" : "disabled"}>0</button>
      <button id="backQ">⌫</button></div></div></div>`;
  }
  el.innerHTML = segHTML() +
    `<div id="results">${results.map(s => `
      <button class="row" data-stop="${s.stop}">
        <div class="dest"><span class="name">${esc(s.name_tc)}</span>
        ${stopCode(s.stop) ? `<span class="sub"> (${esc(stopCode(s.stop))})</span>` : ""}</div>
        <span class="chev">›</span></button>`).join("") ||
      ((codeQ || nameQ) ? `<p class="hint">搵唔到車站</p>` : "")}</div>` + pad;
  bindSeg(el);
  el.querySelectorAll("[data-key]").forEach(b => b.onclick = () => { codeQ += b.dataset.key; renderStopSearch(); });
  el.querySelectorAll("[data-stop]").forEach(b => b.onclick = () =>
    go({ name: "stop", stop: b.dataset.stop, tab: "nearby", back: { name: "nearby" } }));
  if ($("#backQ")) $("#backQ").onclick = () => { codeQ = codeQ.slice(0, -1); renderStopSearch(); };
  if ($("#clearQ")) $("#clearQ").onclick = () => { codeQ = ""; renderStopSearch(); };
  if ($("#toName")) $("#toName").onclick = () => { nameMode = true; renderStopSearch(); };
  if ($("#toCode")) $("#toCode").onclick = () => { nameMode = false; nameQ = ""; renderStopSearch(); };
  const ni = $("#nameInput");
  if (ni) { ni.oninput = () => { nameQ = ni.value.trim();
    const v = ni.value; renderStopSearch();
    const n2 = $("#nameInput"); n2.focus(); n2.setSelectionRange(v.length, v.length); }; }
}
function renderStop() {
  $("#title").textContent = "車站";
  const el = $("#view");
  el.innerHTML = `<div id="stopList"></div>`;
  renderStopList($("#stopList"), view.stop);
}

/* ---------- trip planner （規劃） ----------
   Routing: Transitous MOTIS (community service), bus modes only.
   Geocoding: Photon by Komoot, Hong Kong bounded.
   Privacy: place names go to the geocoder only while typing/selecting;
   coordinates go to Transitous only when 搜尋路線 is tapped. If 現在位置
   is chosen as origin, that coordinate is part of the search query. */
const PLAN_API = "https://api.transitous.org/api/v1/plan";
let planState = { from: null, to: null, fromQ: "", toQ: "", pinFor: "to",
                  results: null, error: "", loading: false, openIdx: -1 };
let planMap = null, planMarkers = {}, planMapView = null;
const planClock = iso => new Date(iso).toLocaleTimeString("zh-HK",
  { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Hong_Kong" });

/* Popular places Photon ranks poorly (typing 機場 never surfaces the
   terminals), kept locally and shown first in suggestions. */
const COMMON_PLACES = [
  { label: "機場一號客運大樓", keys: "機場一號客運大樓 1號客運大樓 T1", lat: 22.31586, lon: 113.93592 },
  { label: "機場二號客運大樓", keys: "機場二號客運大樓 2號客運大樓 T2", lat: 22.31633, lon: 113.93795 },
];
async function geocode(q, retried) {
  const p = await fetchJSON("https://photon.komoot.io/api/?limit=6&lang=default" +
    `&bbox=113.8,22.15,114.45,22.6&q=${encodeURIComponent(q)}`);
  // Photon matches whole names: "機場一號客運大樓" finds nothing while
  // "一號客運大樓" works, so retry dropping leading characters.
  if (!(p.features || []).length && q.length > 4)
    return geocode(q.slice(2), true);
  const seen = new Set();
  // Photon HK names are bilingual ("新屯門中心 Sun Tuen Mun Centre"):
  // keep the Chinese part only, relatives may not read English.
  const zh = t => { const m = t && t.match(/^[\u3400-\u9fff][^A-Za-z]*/);
    return m ? m[0].trim() : t; };
  return (p.features || []).map(f => ({
    label: [f.properties.name, f.properties.district, f.properties.street]
      .map(zh).filter(Boolean).join("，"),
    lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }))
    .filter(h => h.label && !seen.has(h.label) && seen.add(h.label));
}
function planFieldHTML(which, label) {
  const st = planState[which];
  return `<div class="planField">
    <span class="planDot ${which}"></span>
    <input class="planInput" id="plan-${which}" placeholder="${label}：打地名，例如 尖沙咀碼頭"
      value="${esc(which === "from" ? planState.fromQ : planState.toQ)}" autocomplete="off">
    <div class="planSugg" id="sugg-${which}" hidden></div></div>`;
}
function renderPlan() {
  $("#updatedBar").hidden = false;
  $("#title").textContent = "規劃";
  const el = $("#view");
  el.innerHTML = `
    <div class="planBox">
      <div class="planTop">
        <div class="planFields">
          ${planFieldHTML("from", "起點")}
          ${planFieldHTML("to", "終點")}
        </div>
        <div class="planSide">
          <button class="planLoc" id="plan-loc" title="用我現在位置">◎ 現在位置</button>
          <button id="plan-swap" class="planSwap" aria-label="調換起點終點">⇅</button>
        </div>
      </div>
      <button id="plan-go" class="planGo" ${planState.loading ? "disabled" : ""}>
        ${planState.loading ? "搵緊路線…" : "搜尋巴士路線"}</button>
    </div>
    <div class="seg">
      <button id="pin-from" class="${planState.pinFor === "from" ? "active" : ""}">地圖撳位定起點</button>
      <button id="pin-to" class="${planState.pinFor === "to" ? "active" : ""}">地圖撳位定終點</button></div>
    <div class="mapWrap"><div id="planMap"></div></div>
    <div id="planResults">${planResultsHTML()}</div>
    <p class="planNote" style="padding:4px 14px 14px">時間同車資都係估算，撳入路線可以睇即時到站。同色路線可能有轉乘優惠，總車資未計優惠。地名會傳去 Photon（Komoot）搵座標，起點同終點座標會傳去 Transitous 計路線，無追蹤。</p>`;
  bindPlanField("from"); bindPlanField("to");
  $("#plan-swap").onclick = () => {
    [planState.from, planState.to] = [planState.to, planState.from];
    [planState.fromQ, planState.toQ] = [planState.toQ, planState.fromQ];
    clearPlanJourney(); planMapView = null; renderPlan();
  };
  $("#pin-from").onclick = () => { planState.pinFor = "from"; renderPlan(); };
  $("#pin-to").onclick = () => { planState.pinFor = "to"; renderPlan(); };
  $("#plan-loc").onclick = () => {
    if (!navigator.geolocation) { toast("呢部機唔支援定位"); return; }
    toast("定位緊…");
    navigator.geolocation.getCurrentPosition(pos => {
      planState.from = { lat: pos.coords.latitude, lon: pos.coords.longitude, label: "我現在位置" };
      planState.fromQ = "我現在位置"; userPos = planState.from;
      clearPlanJourney(); planMapView = null; renderPlan();
    }, () => toast("攞唔到定位，請打地名或者用地圖揀位"),
    { timeout: 15000, maximumAge: 60000, enableHighAccuracy: true });
  };
  $("#plan-go").onclick = planSearch;
  bindPlanLegs(el);
  if (window.L) initPlanMap();
}
function bindPlanField(which) {
  const input = $("#plan-" + which), sugg = $("#sugg-" + which);
  let timer = null;
  input.oninput = () => {
    planState[which + "Q"] = input.value;
    planState[which] = null; // typing invalidates previous pick
    clearPlanJourney();
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) { sugg.hidden = true; return; }
    timer = setTimeout(async () => {
      try {
        const local = COMMON_PLACES.filter(p => p.keys.includes(q));
        const hits = [...local, ...(await geocode(q))
          .filter(h => !local.some(p => p.label.endsWith(h.label.split("，")[0])))];
        if (input.value.trim() !== q) return;
        sugg.innerHTML = hits.length
          ? hits.map((h, i) => `<button data-hit="${i}">${esc(h.label)}</button>`).join("")
          : `<div class="planNoHit">搵唔到呢個地方，試下打完整啲，或者用地圖撳位</div>`;
        sugg.hidden = false;
        sugg.querySelectorAll("[data-hit]").forEach(b => b.onclick = () => {
          const h = hits[+b.dataset.hit];
          planState[which] = h; planState[which + "Q"] = h.label.split(",")[0];
          sugg.hidden = true; clearPlanJourney(); planMapView = null; renderPlan();
        });
      } catch {
        sugg.innerHTML = `<div class="planNoHit">地名搜尋暫時用唔到，請用地圖撳位</div>`;
        sugg.hidden = false;
      }
    }, 600);
  };
}
function initPlanMap() {
  if (planMap) { planMap.remove(); planMap = null; }
  planJourneyLayer = null; journeyMe = null;
  planMarkers = {};
  planMap = L.map("planMap", { attributionControl: true });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap contributors｜行車時間：運輸署經 DATA.GOV.HK" }).addTo(planMap);
  addJtiLayer(planMap, ".mapWrap");
  const pts = [];
  for (const which of ["from", "to"]) {
    const p = planState[which]; if (!p) continue;
    planMarkers[which] = L.circleMarker([p.lat, p.lon], { radius: 10, weight: 3,
      color: "#fff", fillColor: which === "from" ? "#1a73e8" : "#d9232e", fillOpacity: 1 })
      .addTo(planMap).bindTooltip(which === "from" ? "起點" : "終點",
        { permanent: true, direction: "top", interactive: false, className: "stopLabel", offset: [0, -10] }).openTooltip();
    pts.push([p.lat, p.lon]);
  }
  if (planMapView) planMap.setView(planMapView.center, planMapView.zoom);
  else if (pts.length > 1) planMap.fitBounds(pts, { padding: [40, 40] });
  else if (pts.length) planMap.setView(pts[0], 15);
  else if (userPos) planMap.setView([userPos.lat, userPos.lon], 14);
  else planMap.setView([22.32, 114.17], 11);
  planMap.on("moveend", () => {
    planMapView = { center: planMap.getCenter(), zoom: planMap.getZoom() };
  });
  if (planJourneyIdx >= 0 && planState.results && planState.results[planJourneyIdx])
    drawPlanJourney(planJourneyIdx, false);
  planMap.on("click", e => {
    const which = planState.pinFor;
    planState[which] = { lat: e.latlng.lat, lon: e.latlng.lng, label: "地圖揀位" };
    planState[which + "Q"] = "地圖揀位";
    if (which === "from") planState.pinFor = "to";
    clearPlanJourney(); renderPlan();
  });
}

/* Direct-route supplement: Transitous' HK feed misses some operators
   (e.g. MTR feeder K routes), so also find direct routes from on-device
   data: KMB seed route stop-code sequences + stop catalogue coords,
   MTR seed ordered stops with coords, CTB/NLB seed (own crawl of the
   gov APIs) ordered stop ids + stop coords. Pure function for tests. */
function planDistM(lat1, lon1, lat2, lon2) {
  const R = 6371000, p = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * p / 2) ** 2 +
    Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin((lon2 - lon1) * p / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function findDirectRoutes(from, to, src, radiusM = 800) {
  const walkMins = m => m / 80; // ~4.8 km/h
  const rideMins = (stopsBetween, straightM) =>
    Math.max(2, stopsBetween * 1.1, straightM / 450);
  const out = [];
  const consider = (co, route, bound, svc, dest, board, alight, stopsBetween, fare, boardIdx = 0) => {
    if (!board || !alight || board.stop === alight.stop || stopsBetween < 1) return;
    const straight = planDistM(board.lat, board.long, alight.lat, alight.long);
    if (straight < 250 && stopsBetween < 2) return;
    const ride = rideMins(stopsBetween, straight);
    out.push({ kind: "direct", co, route, bound, svc, dest, board, alight, fare, boardIdx,
      stopsBetween, walkFromM: board.dist, walkToM: alight.dist, rideMins: ride,
      totalMins: walkMins(board.dist) + ride + walkMins(alight.dist) });
  };
  // MTR feeder: ordered stops with coords in seed.
  for (const r of src.mtrRoutes || []) {
    const stopsArr = r.mtrStops || [];
    let best = null;
    stopsArr.forEach(([stop, name, lat, lon], i) => {
      const dFrom = planDistM(from.lat, from.lon, lat, lon);
      if (dFrom > radiusM) return;
      stopsArr.forEach(([stop2, name2, lat2, lon2], j) => {
        if (j <= i) return;
        const dTo = planDistM(to.lat, to.lon, lat2, lon2);
        if (dTo > radiusM) return;
        const score = dFrom + dTo + (j - i) * 60;
        if (!best || score < best.score) best = { score, i, j,
          board: { stop, name, lat, long: lon, dist: dFrom },
          alight: { stop: stop2, name: name2, lat: lat2, long: lon2, dist: dTo } };
      });
    });
    if (best) consider("MTR", r.route, r.bound, r.svc, r.dest_tc,
      best.board, best.alight, best.j - best.i, parseFloat(r.fare) || null, best.i);
  }
  // CTB/NLB: seed route = ordered gov stop ids, coords in seed stops.
  // Prefilter to stops within radius first: 690 CTB directions with up
  // to ~100 stops each makes naive pair loops too slow on a phone.
  for (const r of src.ctbNlbRoutes || []) {
    const boards = [], alights = [];
    r.stops.forEach((id, i) => {
      const st = (src.ctbNlbStops || {})[`${r.co}|${id}`];
      if (!st) return;
      const dFrom = planDistM(from.lat, from.lon, st[1], st[2]);
      if (dFrom <= radiusM)
        boards.push({ i, stop: id, name: st[0], lat: st[1], long: st[2], dist: dFrom });
      const dTo = planDistM(to.lat, to.lon, st[1], st[2]);
      if (dTo <= radiusM)
        alights.push({ i, stop: id, name: st[0], lat: st[1], long: st[2], dist: dTo });
    });
    let best = null;
    for (const b of boards) for (const a of alights) {
      if (a.i <= b.i) continue;
      const score = b.dist + a.dist + (a.i - b.i) * 60;
      if (!best || score < best.score)
        best = { score, i: b.i, j: a.i, board: b, alight: a };
    }
    if (best) {
      let fare = null;
      if (r.co === "CTB") {
        const fares = (src.ctbFares || {})[`${r.route}|${r.bound}`];
        if (fares && fares.length === r.stops.length)
          fare = parseFloat(fares[best.i]) || null;
      }
      consider(r.co, r.route, r.bound, r.svc, r.dest,
        best.board, best.alight, best.j - best.i, fare, best.i);
    }
  }
  // KMB/LWB: seed route = ordered stop codes; nearby catalogue stops give
  // code -> actual stop. Stops without a code (13.8%) can't be matched.
  const nearByCode = pt => {
    const m = new Map();
    for (const st of src.kmbStops || []) {
      const code = (src.stopCodes || {})[st.stop];
      if (!code) continue;
      const dist = planDistM(pt.lat, pt.lon, +st.lat, +st.long);
      if (dist > radiusM) continue;
      if (!m.has(code) || dist < m.get(code).dist)
        m.set(code, { stop: st.stop, name: st.name_tc, lat: +st.lat, long: +st.long, dist });
    }
    return m;
  };
  const fromCodes = nearByCode(from), toCodes = nearByCode(to);
  if (fromCodes.size && toCodes.size) {
    for (const [key, v] of Object.entries(src.kmbSeedRoutes || {})) {
      const codes = (v.c || "").split(",");
      const pairs = [];
      codes.forEach((code, i) => {
        const board = fromCodes.get(code); if (!board) return;
        codes.forEach((code2, j) => {
          if (j <= i) return;
          const alight = toCodes.get(code2); if (!alight) return;
          const score = board.dist + alight.dist + (j - i) * 60;
          pairs.push({ score, board, alight, n: j - i, i });
        });
      });
      if (pairs.length) {
        const [route, bound, svc] = key.split("|");
        const fares = (v.f || "").split(",");
        const best = pairs.reduce((a, b) => b.score < a.score ? b : a);
        const emit = p => consider(undefined, route, bound, svc,
          (src.kmbDest || {})[key] || "", p.board, p.alight, p.n,
          parseFloat(fares[p.i]) || null, p.i);
        emit(best);
        // Also keep an earlier boarding stop with a similar walk: the
        // score above prefers boarding later (fewer stops), but the same
        // bus passes the earlier stop minutes sooner, so walk+wait can
        // be much better there (e.g. 259D at Sun Tuen Mun Centre vs
        // Regency Bay). ETA check later keeps only the better card.
        const alt = pairs.filter(p => p.i < best.i &&
            p.board.stop !== best.board.stop &&
            p.board.dist <= best.board.dist + 400)
          .sort((a, b) => a.board.dist - b.board.dist || a.i - b.i)[0];
        if (alt) emit(alt);
      }
    }
  }
  const byRoute = new Map();
  for (const d of out) {
    const k = `${d.co || ""}|${d.route}|${d.bound}`;
    if (!byRoute.has(k)) byRoute.set(k, []);
    byRoute.get(k).push(d);
  }
  const deduped = [];
  for (const list of byRoute.values()) {
    list.sort((a, b) => a.totalMins - b.totalMins);
    deduped.push(list[0]);
    const alt = list.slice(1).filter(d => d.board.stop !== list[0].board.stop &&
        d.boardIdx < list[0].boardIdx)
      .sort((a, b) => a.boardIdx - b.boardIdx)[0];
    if (alt) deduped.push(alt);
  }
  // Keep 12 candidates: no-service ones are hidden after the ETA check,
  // so a top-6 cut here can drop a good route (e.g. 59M) entirely.
  return deduped.sort((a, b) => a.totalMins - b.totalMins).slice(0, 14);
}
if (typeof module !== "undefined" && module.exports) {
  module.exports.findDirectRoutes = findDirectRoutes;
}
function directRoutesHere(from, to) {
  const kmbDest = {};
  for (const r of routes) kmbDest[`${r.route}|${r.bound}|${r.service_type}`] = r.dest_tc;
  return findDirectRoutes(from, to, {
    mtrRoutes: extraRoutes.filter(r => r.co === "MTR"),
    ctbNlbRoutes: ctbNlb.routes, ctbNlbStops: ctbNlb.stops, ctbFares,
    kmbSeedRoutes: seed.routes, stopCodes: seed.stops,
    kmbStops: [...stops.values()], kmbDest });
}
async function planSearch() {
  clearPlanJourney();
  if (!planState.from || !planState.to) {
    planState.error = "請先揀好起點同終點（打地名揀結果，或者用地圖撳位）。";
    planState.results = null; renderPlan(); return;
  }
  planState.loading = true; planState.error = ""; planState.note = ""; renderPlan();
  const { from, to } = planState;
  // On-device direct routes (Transitous feed misses some operators).
  const direct = directRoutesHere(from, to);
  const url = `${PLAN_API}?fromPlace=${from.lat},${from.lon}&toPlace=${to.lat},${to.lon}` +
    `&time=${encodeURIComponent(new Date().toISOString())}&numItineraries=8&transitModes=BUS`;
  let its = [], transitousOk = true;
  try {
    const j = await fetchJSON(url);
    its = (j.itineraries || []).filter(it => !it.legs.some(l => l.agencyId === "GMB")); // no minibus itineraries
    const seen = new Set();
    its = its.filter(it => {
      const sig = it.legs.map(l => l.mode + (l.routeShortName || "") +
        (l.startTime || "") + (l.endTime || "")).join("|");
      if (seen.has(sig)) return false; seen.add(sig); return true;
    });
    // Prefer our direct card over a Transitous single-bus itinerary for
    // the same route: ours opens the route page with live ETA.
    const directKeys = new Set(direct.map(d => `${d.co || "KMB"}|${d.route}`));
    its = its.filter(it => {
      const busLegs = it.legs.filter(l => l.mode !== "WALK");
      return !(busLegs.length === 1 &&
        directKeys.has(`${busLegs[0].agencyId}|${busLegs[0].routeShortName}`));
    }).sort((a, b) => a.duration - b.duration).slice(0, 6);
  } catch { transitousOk = false; }
  // Next-bus wait for direct cards (live ETA), capped so search stays snappy.
  await Promise.all(direct.map(async d => {
    if ((d.co === "NLB" || d.co === "CTB") && d.fare == null) {
      try {
        const list = await routeStopList(d.co, d.route, d.bound, d.svc,
          findRoute(d.co, d.route, d.bound, d.svc));
        const st = list.find(x => x.stop === d.board.stop);
        if (st) d.fare = parseFloat(st.fare) || null;
      } catch { /* fare optional; total hidden if missing */ }
    }
    try {
      // Same route may have several service types (different origins,
      // e.g. 59M): check them all, one empty variant must not hide it.
      const svcs = d.co ? [d.svc] : [...new Set(routes
        .filter(r => r.route === d.route && r.bound === d.bound)
        .map(r => r.service_type))];
      const lists = await Promise.race([
        Promise.all(svcs.map(svc =>
          routeEta(d.board.stop, d.route, d.bound, svc, d.co).catch(() => []))),
        new Promise((_, rej) => setTimeout(rej, 4000))]);
      let items = lists.flat().sort((a, b) => a.ts - b.ts);
      if (!items.length && !d.co) {
        // Board stop may only be served by a special variant with no bus
        // now (e.g. 59M at its special terminus): try the same route's
        // other variants' stops near the origin before hiding the card.
        const byCode = {};
        for (const [stopId, code] of Object.entries(seed.stops || {}))
          if (!byCode[code]) byCode[code] = stopId;
        const alightCode = (seed.stops || {})[d.alight.stop];
        const cand = new Map();
        for (const svc of svcs) {
          const codes = ((seed.routes[`${d.route}|${d.bound}|${svc}`] || {}).c || "").split(",");
          const ai = codes.indexOf(alightCode);
          codes.forEach((code, i) => {
            if (ai >= 0 && i >= ai) return;
            const stopId = byCode[code], st = stopId && stops.get(stopId);
            if (!st || stopId === d.board.stop) return;
            const dist = planDistM(from.lat, from.lon, +st.lat, +st.long);
            if (dist <= 800 && !cand.has(stopId))
              cand.set(stopId, { svc, dist, name: st.name_tc, lat: +st.lat, long: +st.long });
          });
        }
        const near = [...cand.entries()].sort((a, b) => a[1].dist - b[1].dist).slice(0, 6);
        const alt = await Promise.race([
          Promise.all(near.map(([stopId, c]) =>
            routeEta(stopId, d.route, d.bound, c.svc, d.co)
              .then(list => list.map(it => ({ ...it, stopId, c }))).catch(() => []))),
          new Promise((_, rej) => setTimeout(rej, 4000))]);
        // Pick by walk + wait, not just earliest bus: a farther stop
        // with a bus now can still lose to a nearer stop.
        items = alt.flat().sort((a, b) =>
          (a.c.dist / 80 + Math.max(0, (a.ts - Date.now()) / 60000)) -
          (b.c.dist / 80 + Math.max(0, (b.ts - Date.now()) / 60000)));
        if (items.length) {
          const c = items[0].c;
          d.totalMins += (c.dist - d.board.dist) / 80;
          d.walkFromM = c.dist;
          d.board = { stop: items[0].stopId, name: c.name, lat: c.lat, long: c.long, dist: c.dist };
          d.svc = c.svc;
        }
      }
      if (items.length) {
        d.nextMins = Math.max(0, etaMinutes(items[0].ts, Date.now()));
        d.totalMins += Math.min(d.nextMins, 30);
      } else d.noEta = true; // special/no service now: hidden below
    } catch { /* ETA optional on planner card */ }
  }));
  // Sort by arrival time (earliest first), not journey duration: a
  // longer ride leaving now can still arrive before a short one later.
  const nowMs = Date.now();
  const directBest = new Map();
  for (const d of direct) {
    const k = `${d.co || ""}|${d.route}|${d.bound}`;
    const cur = directBest.get(k);
    if (!cur || (cur.noEta && !d.noEta) ||
        (!d.noEta && d.totalMins < cur.totalMins)) directBest.set(k, d);
  }
  const merged = [
    ...[...directBest.values()].filter(d => !d.noEta)
      .map(d => ({ ...d, arrMs: nowMs + d.totalMins * 60000 })),
    ...its.map(it => ({ kind: "itin", it, arrMs: new Date(it.endTime).getTime() })),
  ].sort((a, b) => (a.kind === "direct" ? 0 : 1) - (b.kind === "direct" ? 0 : 1) ||
    a.arrMs - b.arrMs).slice(0, 8);
  planState.results = merged.length ? merged : null;
  planState.openIdx = -1;
  if (!merged.length)
    planState.error = transitousOk
      ? "搵唔到巴士路線，試下將起點／終點揀近大路少少。"
      : "路線規劃服務暫時連唔到，請檢查網絡再試。";
  else if (!transitousOk)
    planState.note = "Transitous 暫時連唔到，以下只係手機本地計嘅直達路線。";
  planState.loading = false;
  if (view.name === "plan") renderPlan();
  enrichPlanNames(its); // Chinese stop names, async; English shown meanwhile
}
/* Structured leg rows: every walk/bus row uses the same grid —
   time column | icon/route-chip column | text | chevron — so times
   always sit in one column and walk/bus rows line up. */
function planRowHTML(time, chip, main, chev) {
  return `<span class="planRow"><span class="planTime">${time}</span>` +
    `<span class="planChipCol">${chip}</span>` +
    `<span class="planLegMain">${main}</span>` +
    `<span class="chev">${chev ? "›" : ""}</span></span>`;
}
const planWalkChip = `<span class="planRoute walkChip">步行</span>`;
function planWalkRowHTML(time, mins, destText, extra) {
  return `<div class="planLeg walk">${planRowHTML(time, planWalkChip,
    `${mins} 分鐘${destText}${extra || ""}`)}</div>`;
}
function planBusRowsHTML(o) {
  // o: {route, dest, board, alight, tBoard, tAlight, sub}
  const chip = `<span class="planRoute ${coClass(o.co, o.route)}">${esc(o.route)}</span>`;
  return planRowHTML(o.tBoard, chip,
      `<b>往 ${esc(o.dest)}</b>${o.sub ? `<span class="sub">${esc(o.sub)}</span>` : ""}`, true) +
    planRowHTML("", "", `${esc(o.board)} 上車`) +
    planRowHTML(o.tAlight, "", `${esc(o.alight)} 落車`);
}

const briefBusIcon = `<svg class="briefIcon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4 16c0 .88.39 1.67 1 2.22V20a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1v-1h8v1a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1v-1.78c.61-.55 1-1.34 1-2.22V6c0-3.5-3.58-4-8-4s-8 .5-8 4v10zm3.5 1c-.83 0-1.5-.67-1.5-1.5S6.67 14 7.5 14s1.5.67 1.5 1.5S8.33 17 7.5 17zm9 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zm1.5-6H6V6h12v5z"/></svg>`;
const briefWalkIcon = `<svg class="briefIcon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13.5 5.5c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zM9.8 8.9 7 23h2.1l1.8-8 2.1 2v6h2v-7.5l-2.1-2 .6-3C14.8 12 16.8 13 19 13v-2c-1.9 0-3.5-1-4.3-2.4l-1-1.6c-.4-.6-1-1-1.7-1-.3 0-.5.1-.8.1l-5.2 2.2v4.7h2V9.8l1.8-.9"/></svg>`;

/* Operator colours like Google Maps, so same-company legs (where
   interchange discounts may apply) are easy to spot. */
const LWB_ROUTES = new Set(("A31 A32 A33 A33X A36 A37 A38 A41 A41P A43 A43P A46 A47X " +
  "E31 E32 E32A E33 E33P E36 E36A E36C E36P E36S E37 E37C E41 E42 E42C E42P E43 " +
  "NA31 NA32 NA33 NA36 NA37 NA38 NA40 NA41 NA43 NA47 NA47X NE31 NE32 NE33 NE36 NE37 NE38 NE40 NE41 NE43 " +
  "R8 R33 R42 S1 S64 S64C S64P S64X X1 X33 X36 X40 X41 X43 X47").split(" "));
function coClass(co, route) {
  if (co === "CTB") return "coCTB";
  if (co === "NLB") return "coNLB";
  if (co === "MTR") return "coMTR";
  if (co === "LWB" || ((co === "KMB" || !co) && LWB_ROUTES.has(route))) return "coLWB";
  return "coKMB";
}
function planBriefHTML(items, idx) {
  // items: [{walk:mins} | {route}] -> Google-Maps-style one-line summary.
  return `<div class="planBrief">` + items.map((it, si) => it.route
    ? `<span class="briefSeg">${briefBusIcon}<span class="planRoute briefChip ${coClass(it.co, it.route)}">${esc(it.route)}</span></span>`
    : `<span class="briefSeg briefWalk">${briefWalkIcon}<span class="briefWalkMins">${it.walk}</span></span>`)
    .join(`<span class="briefArrow">›</span>`) + `</div>`;
}
function planCardHTML(idx, head, brief, body, dep) {
  const open = planState.openIdx === idx;
  const [dur, sub] = head.split("\n");
  return `<div class="planCard">
    <div class="planHeadBtn">
      <button class="planHeadTap" data-plan-toggle="${idx}">${dur}</button>
      <button class="planToggle" data-plan-map="${idx}">路程</button>
      <button class="planToggle" data-plan-toggle="${idx}">${open ? "收起 ▴" : "詳情 ▾"}</button></div>
    <div class="planSubRow">${sub || ""}</div>
    ${brief}
    ${dep ? `<div class="planDep">${dep}</div>` : ""}
    ${open ? `<div class="planBody">${body}</div>` : ""}
  </div>`;
}
const fmtFare = f => "$" + (Math.round(f * 10) / 10).toFixed(1).replace(/\.0$/, "");
function directCardHTML(d, idx) {
  const walk = m => Math.max(1, Math.round(m / 80));
  const next = d.nextMins != null
    ? `下一班<br>${d.nextMins < 1 ? "即將到站" : d.nextMins + " 分鐘"}`
    : d.noEta ? "暫時未有<br>班次" : "";
  const body =
      planWalkRowHTML("", walk(d.walkFromM), `去 ${esc(d.board.name)}`,
        `<span class="sub">約 ${Math.round(d.walkFromM)} 米</span>`) +
      `<button class="planLeg bus" data-direct="${idx}">${planBusRowsHTML({
        route: d.route, co: d.co, dest: d.dest, board: d.board.name, alight: d.alight.name,
        tBoard: next, tAlight: "", sub: `${d.stopsBetween} 個站` })}</button>` +
      planWalkRowHTML("", walk(d.walkToM), "到終點",
        `<span class="sub">約 ${Math.round(d.walkToM)} 米</span>`);
  const depT = Date.now();
  const arrT = depT + d.totalMins * 60000;
  const clock = t => new Date(t).toLocaleTimeString("zh-HK",
    { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Hong_Kong" });
  return planCardHTML(idx,
    `<span class="planDur">約 ${Math.round(d.totalMins)} 分鐘</span>
     <span class="planSub">${clock(depT)} – ${clock(arrT)} · 直達${d.fare ? ` · 總車資 ${fmtFare(d.fare)}` : ""}</span>`,
    planBriefHTML([{ walk: walk(d.walkFromM) }, { route: d.route, co: d.co },
                   { walk: walk(d.walkToM) }], idx),
    body,
    d.nextMins != null
      ? `下一班：${d.nextMins < 1 ? "即將到站" : d.nextMins + " 分鐘後"}由${esc(d.board.name)}開出`
      : d.noEta ? `暫時未有班次資料（${esc(d.board.name)}上車）` : "");
}
function itinLegHTML(l, li, idx, legs) {
  if (l.mode === "WALK") {
    const next = legs.slice(li + 1).find(x => x.mode !== "WALK");
    const dest = !l.to.name || l.to.name === "END" ? "到終點"
      : `去 ${esc((next && next._zh && next._zh.board) || l.to.name)}`;
    return planWalkRowHTML(planClock(l.startTime),
      Math.max(1, Math.round(l.duration / 60)), dest);
  }
  const zh = l._zh || {};
  return `<button class="planLeg bus" data-leg="${idx}|${li}">${planBusRowsHTML({
    route: l.routeShortName || "", co: l.agencyId, dest: zh.dest || l.headsign || "",
    board: zh.board || l.from.name, alight: zh.alight || l.to.name,
    tBoard: planClock(l.startTime), tAlight: planClock(l.endTime) })}</button>`;
}
function itinFareText(it) {
  const legs = it.legs.filter(l => l.mode !== "WALK");
  const fares = legs.map(l => l._zh && l._zh.fare);
  if (!fares.length || fares.some(f => !f)) return ""; // no partial totals
  return ` · 總車資 ${fmtFare(fares.reduce((a, f) => a + f, 0))}`;
}
function planResultsHTML() {
  if (planState.error) return `<p class="hint">${esc(planState.error)}</p>`;
  if (!planState.results) return "";
  return `<p style="color:#d9232e;font-weight:800;font-size:17px;padding:10px 14px 0;margin:0">規劃到達時間只係估算，可能差好遠。出發前請撳入路線睇即時到站時間。</p>` + (planState.note ? `<p class="hint">${esc(planState.note)}</p>` : "") +
    planState.results.map((r, idx) => r.kind === "direct" ? directCardHTML(r, idx)
      : planCardHTML(idx,
        `<span class="planDur">${Math.round(r.it.duration / 60)} 分鐘</span>
         <span class="planSub">${planClock(r.it.startTime)} – ${planClock(r.it.endTime)} · ${r.it.transfers ? `轉車 ${r.it.transfers} 次` : "直達"}${itinFareText(r.it)}</span>`,
        planBriefHTML(r.it.legs.map(l => l.mode === "WALK"
          ? { walk: Math.max(1, Math.round(l.duration / 60)) }
          : { route: l.routeShortName || "", co: l.agencyId }), idx),
        r.it.legs.map((l, li) => itinLegHTML(l, li, idx, r.it.legs)).join(""),
        (() => { const f = r.it.legs.find(l => l.mode !== "WALK");
          return f ? `預定開出時間：${planClock(f.startTime)} 由${esc((f._zh && f._zh.board) || f.from.name)}開出` : ""; })())
    ).join("");
}
/* Chinese names for Transitous legs: match the leg's boarding/alighting
   coordinates against our own route stop lists (routeStopList, cached in
   routeCache) and take the Chinese stop names + direction destination.
   Runs after results render; English stays on any miss. */
const planZhCache = new Map();
async function resolveLegZh(leg) {
  const co = AGENCY_CO[leg.agencyId];
  if (!leg.routeShortName) return null;
  const key = [leg.agencyId, leg.routeShortName,
    leg.from.lat.toFixed(5), leg.from.lon.toFixed(5),
    leg.to.lat.toFixed(5), leg.to.lon.toFixed(5)].join("|");
  if (planZhCache.has(key)) return planZhCache.get(key);
  let best = null;
  let cands = (leg.agencyId in AGENCY_CO)
    ? allRoutes().filter(r => (r.co || "") === (co || "") &&
        r.route === leg.routeShortName)
    : [];
  if (!cands.length) cands = allRoutes().filter(r => r.route === leg.routeShortName);
  await Promise.all(cands.map(async r => {
    const svc = r.service_type ?? r.svc;
    const rKey = `${r.co || ""}|${r.route}|${r.bound}|${svc}`;
    try {
      if (!routeCache[rKey]) routeCache[rKey] = await routeStopList(r.co, r.route, r.bound, svc, r);
    } catch { return; }
    const list = routeCache[rKey];
    let bi = -1, ai = -1, bd = 1e9, ad = 1e9;
    list.forEach((st, i) => {
      if (!isFinite(st.lat) || !isFinite(st.long)) return;
      const d1 = haversine(leg.from.lat, leg.from.lon, st.lat, st.long);
      if (d1 < bd) { bd = d1; bi = i; }
      const d2 = haversine(leg.to.lat, leg.to.lon, st.lat, st.long);
      if (d2 < ad) { ad = d2; ai = i; }
    });
    if (bi < 0 || ai < 0 || bd > 300 || ad > 300) return;
    const score = bd + ad + (ai > bi ? 0 : 10000); // prefer right direction
    if (!best || score < best.score)
      best = { score, dest: r.dest_tc, board: list[bi].name, alight: list[ai].name, fare: parseFloat(list[bi].fare) || null };
  }));
  if (!best) {
    // Fallback: nearest own stop by coordinates (any operator), e.g.
    // MTR feeder legs whose agency id does not match our catalogue.
    const nearName = (lat, lon) => {
      let bn = null, bd = 300;
      const scan = (name, slat, slon) => {
        const d = haversine(lat, lon, +slat, +slon);
        if (d < bd) { bd = d; bn = name; } };
      for (const st of stops.values()) scan(st.name_tc, st.lat, st.long);
      for (const st of mtrStops.values()) scan(st.name_tc, st.lat, st.long);
      for (const [k, v] of Object.entries(ctbNlb.stops || {})) scan(v[0], v[1], v[2]);
      return bn;
    };
    const board = nearName(leg.from.lat, leg.from.lon);
    const alight = nearName(leg.to.lat, leg.to.lon);
    if (board || alight)
      best = { dest: leg.routeLongName || "", board: board || leg.from.name,
               alight: alight || leg.to.name, fare: null };
  }
  const zh = best ? { dest: best.dest, board: best.board, alight: best.alight, fare: best.fare } : null;
  planZhCache.set(key, zh);
  return zh;
}
async function enrichPlanNames(its) {
  const legs = its.flatMap(it => it.legs.filter(l => l.mode !== "WALK" && !l._zh));
  if (!legs.length) return;
  let changed = false;
  const jobs = legs.map(async l => {
    try { const zh = await resolveLegZh(l); if (zh) { l._zh = zh; changed = true; } }
    catch { /* keep English */ }
  });
  await Promise.all(jobs);
  if (!changed || view.name !== "plan" || !planState.results) return;
  const box = $("#planResults");
  if (box) { box.innerHTML = planResultsHTML(); bindPlanLegs($("#view")); }
}
const AGENCY_CO = { KMB: undefined, LWB: undefined, CTB: "CTB", NLB: "NLB", MTR: "MTR", MTRB: "MTR", "MTR Bus": "MTR" };
function bindPlanLegs(el) {
  el.querySelectorAll("[data-plan-map]").forEach(b => b.onclick = () =>
    drawPlanJourney(+b.dataset.planMap, true));
  el.querySelectorAll("[data-plan-toggle]").forEach(b => b.onclick = () => {
    const i = +b.dataset.planToggle;
    planState.openIdx = planState.openIdx === i ? -1 : i;
    const box = $("#planResults");
    if (box) { box.innerHTML = planResultsHTML(); bindPlanLegs(el); }
  });
  el.querySelectorAll("[data-direct]").forEach(b => b.onclick = () => {
    const d = planState.results[+b.dataset.direct];
    go({ name: "route", co: d.co, route: d.route, bound: d.bound,
         svc: d.svc, selStop: d.board.stop, tab: "plan", back: { name: "plan" } });
  });
  el.querySelectorAll("[data-leg]").forEach(b => b.onclick = async () => {
    const [idx, li] = b.dataset.leg.split("|").map(Number);
    const leg = planState.results[idx].it.legs[li];
    let co = AGENCY_CO[leg.agencyId];
    let cands = (leg.agencyId in AGENCY_CO)
      ? allRoutes().filter(r => (r.co || "") === (co || "") &&
          r.route === leg.routeShortName)
      : [];
    if (!cands.length) { // agency id mismatch: try any operator
      cands = allRoutes().filter(r => r.route === leg.routeShortName);
      if (cands.length) co = cands[0].co;
    }
    if (!cands.length) { toast("呢條線唔喺我哋目錄入面"); return; }
    toast("開緊路線頁…");
    // Match direction/service by nearest boarding stop to the leg origin.
    let best = null;
    for (const r of cands) {
      const svc = r.service_type ?? r.svc;
      const key = `${co || ""}|${r.route}|${r.bound}|${svc}`;
      try {
        if (!routeCache[key]) routeCache[key] = await routeStopList(co, r.route, r.bound, svc, r);
      } catch { continue; }
      for (const s of routeCache[key]) {
        if (!isFinite(s.lat)) continue;
        const d = haversine(leg.from.lat, leg.from.lon, s.lat, s.long);
        if (!best || d < best.d) best = { d, r, svc, stop: s.stop };
      }
    }
    if (!best || best.d > 400) { toast("對唔上車站，開唔到路線頁"); return; }
    go({ name: "route", co, route: leg.routeShortName, bound: best.r.bound,
         svc: best.svc, selStop: best.stop, tab: "plan", back: { name: "plan" } });
  });
}

/* Journey route （路程）: drawn on the planner page's own map, not an
   overlay. Transitous legs carry legGeometry (encoded polyline,
   precision 7) for walk and bus legs; direct cards build the bus line
   from our stop lists and walk lines from the foot router (straight
   dashed fallback). The drawn line is static: only the live GPS blue
   dot moves, watching only while a journey is displayed on the
   planner page. GPS stays on the phone. */
const CO_COLOR = { coKMB: "#d9232e", coLWB: "#f08c00", coCTB: "#e6b800",
                   coNLB: "#2e9e5b", coMTR: "#005eb8" };
function decodePolyline(str, precision) {
  const factor = 10 ** (precision || 7), pts = [];
  let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    for (const isLon of [false, true]) {
      let shift = 0, result = 0, b;
      // Arithmetic, not bitwise: precision-7 longitudes overflow 32-bit.
      do { b = str.charCodeAt(i++) - 63; result += (b & 31) * 2 ** shift; shift += 5; }
      while (b >= 32);
      const delta = result % 2 ? -(result + 1) / 2 : result / 2;
      if (isLon) lon += delta; else lat += delta;
    }
    pts.push([lat / factor, lon / factor]);
  }
  return pts;
}
function stopJourneyWatch() {
  if (journeyWatchId !== null && navigator.geolocation)
    navigator.geolocation.clearWatch(journeyWatchId);
  journeyWatchId = null;
  if (!liveWatchId) stopHeading();
}
function startJourneyWatch() {
  startHeading();
  if (journeyWatchId !== null || !navigator.geolocation) return;
  journeyWatchId = navigator.geolocation.watchPosition(pos => {
    const p = { lat: pos.coords.latitude, lon: pos.coords.longitude };
    userPos = p;
    // Only the blue dot moves; the journey line is never redrawn.
    if (!planMap || view.name !== "plan" || planJourneyIdx < 0) return;
    if (journeyMe && planMap.hasLayer(journeyMe)) journeyMe.setLatLng([p.lat, p.lon]);
    else journeyMe = L.marker([p.lat, p.lon], { icon: meIcon(), interactive: false })
      .addTo(planMap).bindTooltip("你", { permanent: true, direction: "top",
        interactive: false, className: "meLabel", offset: [0, -10] }).openTooltip();
  }, () => { /* no dot; map still works */ },
  { enableHighAccuracy: true, maximumAge: 3000, timeout: 20000 });
}
function clearPlanJourney() {
  journeySeq++;
  planJourneyIdx = -1;
  stopJourneyWatch();
  if (planJourneyLayer && planMap) planMap.removeLayer(planJourneyLayer);
  planJourneyLayer = null;
  if (journeyMe && planMap && planMap.hasLayer(journeyMe)) planMap.removeLayer(journeyMe);
  journeyMe = null;
}
async function footRoutePts(a, b) {
  const url = "https://routing.openstreetmap.de/routed-foot/route/v1/driving/" +
    `${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`;
  const j = await fetchJSON(url);
  const coords = j && j.routes && j.routes[0] && j.routes[0].geometry &&
    j.routes[0].geometry.coordinates;
  if (!coords || coords.length < 2) throw new Error("no route");
  return coords.map(c => [c[1], c[0]]);
}
function journeyLabel(layer, p, text, color) {
  L.circleMarker([p.lat, p.lon], { radius: 8, weight: 3, color: "#fff",
    fillColor: color, fillOpacity: 1, interactive: false }).addTo(layer)
    .bindTooltip(esc(text), { permanent: true, direction: "top",
      interactive: false, className: "stopLabel", offset: [0, -10] }).openTooltip();
}
function drawPlanJourney(idx, scrollTop) {
  const r = planState.results && planState.results[idx];
  if (!r || !window.L || !planMap || !planState.from || !planState.to) return;
  const seq = ++journeySeq;
  planJourneyIdx = idx;
  if (planJourneyLayer) planMap.removeLayer(planJourneyLayer);
  const layer = planJourneyLayer = L.layerGroup().addTo(planMap);
  const from = planState.from, to = planState.to;
  const bounds = L.latLngBounds([[from.lat, from.lon], [to.lat, to.lon]]);
  const draw = (pts, opts) => {
    if (!pts || pts.length < 2 || seq !== journeySeq || planJourneyLayer !== layer)
      return null;
    const line = L.polyline(pts, { interactive: false, ...opts }).addTo(layer);
    bounds.extend(line.getBounds());
    return line;
  };
  const walkOpts = { color: "#1a73e8", weight: 4, dashArray: "2 8", lineCap: "round", opacity: .95 }; // dotted = walking
  const dashOpts = { color: "#1a73e8", weight: 3, dashArray: "6 6", opacity: .8 };
  if (r.kind === "direct") {
    const board = { lat: r.board.lat, lon: r.board.long };
    const alight = { lat: r.alight.lat, lon: r.alight.long };
    journeyLabel(layer, board, r.board.name, "#5f7a89");
    journeyLabel(layer, alight, r.alight.name, "#5f7a89");
    // Bus line from our stop list between board and alight.
    (async () => {
      let pts = null;
      try {
        const key = `${r.co || ""}|${r.route}|${r.bound}|${r.svc}`;
        if (!routeCache[key]) routeCache[key] = await routeStopList(
          r.co, r.route, r.bound, r.svc, findRoute(r.co, r.route, r.bound, r.svc));
        const list = routeCache[key];
        const bi = list.findIndex(x => x.stop === r.board.stop);
        const ai = list.findIndex(x => x.stop === r.alight.stop);
        if (bi >= 0 && ai > bi)
          pts = list.slice(bi, ai + 1).filter(x => isFinite(x.lat))
            .map(x => [+x.lat, +x.long]);
        // Previous stop on the same route: grey dashed walk option.
        if (bi > 0 && isFinite(list[bi - 1].lat)) {
          const prev = { lat: +list[bi - 1].lat, lon: +list[bi - 1].long };
          journeyLabel(layer, prev, list[bi - 1].name_tc || list[bi - 1].name || "", "#999");
          const grey = { color: "#888", weight: 3, dashArray: "6 6", opacity: .8 };
          const dash = draw([[from.lat, from.lon], [prev.lat, prev.lon]], grey);
          footRoutePts(from, prev).then(p => {
            if (seq !== journeySeq || planJourneyLayer !== layer) return;
            if (dash) layer.removeLayer(dash);
            draw(p, { ...grey, dashArray: "2 8", lineCap: "round" });
          }).catch(() => { /* keep dashed */ });
        }
      } catch { /* straight fallback below */ }
      draw(pts && pts.length > 1 ? pts : [[board.lat, board.lon], [alight.lat, alight.lon]],
        { color: CO_COLOR[coClass(r.co, r.route)], weight: 5, opacity: .9 });
    })();
    for (const [a, b] of [[from, board], [alight, to]]) {
      const dash = draw([[a.lat, a.lon], [b.lat, b.lon]], dashOpts);
      footRoutePts(a, b).then(pts => {
        if (seq !== journeySeq || planJourneyLayer !== layer) return;
        if (dash) layer.removeLayer(dash);
        draw(pts, walkOpts);
      }).catch(() => { /* keep dashed */ });
    }
  } else {
    for (const l of r.it.legs) {
      const g = l.legGeometry;
      const pts = g && g.points ? decodePolyline(g.points, g.precision)
        : [[l.from.lat, l.from.lon], [l.to.lat, l.to.lon]];
      if (l.mode === "WALK") draw(pts, walkOpts);
      else {
        draw(pts, { color: CO_COLOR[coClass(l.agencyId, l.routeShortName)],
                    weight: 5, opacity: .9 });
        const zh = l._zh || {};
        journeyLabel(layer, l.from, zh.board || l.from.name, "#5f7a89");
        journeyLabel(layer, l.to, zh.alight || l.to.name, "#5f7a89");
      }
    }
  }
  journeyLabel(layer, from, "起點", "#1a73e8");
  journeyLabel(layer, to, "終點", "#d9232e");
  // Zoom to the first walking leg (origin -> first boarding stop) so the
  // user can see where to walk first; whole route still drawn.
  let firstBoard = null;
  if (r.kind === "direct") firstBoard = { lat: r.board.lat, lon: r.board.long };
  else { const bl = r.it.legs.find(l => l.mode !== "WALK");
         if (bl) firstBoard = bl.from; }
  if (firstBoard)
    planMap.fitBounds([[from.lat, from.lon], [firstBoard.lat, firstBoard.lon]],
      { padding: [48, 48], maxZoom: 17 });
  else planMap.fitBounds(bounds, { padding: [36, 36] });
  if (scrollTop) window.scrollTo({ top: 0, behavior: "smooth" });
  startJourneyWatch();
}

/* ---------- boot ---------- */
(async () => {
  try {
    await loadCatalogue();
    render();
  } catch {
    $("#view").innerHTML = `<p class="hint">首次載入需要網絡攞路線資料，請連接網絡再開。</p>`;
  }
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
})();
