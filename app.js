"use strict";
/* 無廣告巴士到站 — truly client-side PWA.
   GPS is used locally only; favourites/recents stay in localStorage.
   ETA/catalogue come straight from data.etabus.gov.hk. */
const API = "https://data.etabus.gov.hk/v1/transport/kmb";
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
let routes = [], stops = new Map(), seed = { routes: {}, stops: {} };
let favourites = JSON.parse(localStorage.getItem("favourites") || "[]");
let recents = JSON.parse(localStorage.getItem("recents") || "[]");
let view = { name: "home" };
let pollFn = null, lastPoll = 0;

const favKey = f => [f.route, f.bound, f.svc, f.stop].join("|");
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
  const r = await fetch(url);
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
}

/* ---------- ETA fetching ---------- */
function toEtaItems(data, bound, svc) {
  return (data || [])
    .filter(e => e.eta && (!bound || e.dir === bound) && (!svc || String(e.service_type) === String(svc)))
    .map(e => ({ ts: Date.parse(e.eta), scheduled: /原定|預定|Scheduled/.test(e.rmk_tc + e.rmk_en),
                 dest: e.dest_tc, route: e.route, dir: e.dir, svc: String(e.service_type) }));
}
async function routeEta(stopId, route, bound, svc) {
  const j = await fetchJSON(`${API}/eta/${stopId}/${route}/${svc}`);
  return mergeEtas(toEtaItems(j.data, bound, svc), Date.now()).slice(0, 3);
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
async function runPoll() {
  if (!pollFn) return;
  lastPoll = Date.now();
  try {
    await pollFn();
    $("#updatedAt").textContent = "更新於 " + new Date().toLocaleTimeString("zh-HK", { hour12: false });
  } catch { /* keep old data */ }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) runPoll(); });
window.addEventListener("focus", runPoll);
$("#refreshBtn").onclick = runPoll;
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
  const tab = view.name === "route" || view.name === "stop" ? (view.tab || "search") : view.name;
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  $("#backBtn").hidden = !(view.name === "route" || view.name === "stop");
  $("#swapBtn").hidden = view.name !== "route";
  setPoll(null);
  ({ home: renderHome, fav: renderFav, search: renderSearch,
     nearby: renderNearby, route: renderRoute, stop: renderStop }[view.name] || renderHome)();
}
function favRowHTML(f) {
  return `<div class="row" data-favrow="${esc(favKey(f))}">
    <div class="routeNo">${esc(f.route)}</div>
    <div class="dest"><span class="to">往</span> <span class="name">${esc(f.dest)}</span>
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
    if (f) go({ name: "route", route: f.route, bound: f.bound, svc: f.svc, selStop: f.stop, tab: view.name, back: { name: view.name } });
  });
}
async function pollFavs() {
  await Promise.all(favourites.map(async f => {
    const cell = document.querySelector(`[data-faveta="${CSS.escape(favKey(f))}"]`);
    if (!cell) return;
    try { cell.innerHTML = bigMinsHTML(await routeEta(f.stop, f.route, f.bound, f.svc)); } catch {}
  }));
}
function renderHome() {
  $("#title").textContent = "主頁";
  const el = $("#view");
  let h = "";
  if (favourites.length) h += `<div class="sectionTitle">收藏</div>` + favourites.map(favRowHTML).join("");
  else h += `<p class="hint">未有收藏。<br>去「搜尋」搵路線，或者「鄰近」睇附近車站，撳 ☆收藏 加到呢度。</p>`;
  if (recents.length) {
    h += `<div class="sectionTitle">最近搜尋</div>` + recents.map(r =>
      `<button class="row" data-recent="${esc(r.route)}|${r.bound}|${r.svc}">
        <div class="routeNo">${esc(r.route)}</div>
        <div class="dest"><span class="to">往</span> <span class="name">${esc(r.dest)}</span></div>
        <span class="chev">›</span></button>`).join("");
  }
  el.innerHTML = h;
  bindFavRows(el);
  el.querySelectorAll("[data-recent]").forEach(b => b.onclick = () => {
    const [route, bound, svc] = b.dataset.recent.split("|");
    go({ name: "route", route, bound, svc, tab: "home", back: { name: "home" } });
  });
  if (favourites.length) setPoll(pollFavs);
}
function renderFav() {
  $("#title").textContent = "收藏";
  const el = $("#view");
  el.innerHTML = favourites.length ? favourites.map(favRowHTML).join("")
    : `<p class="hint">未有收藏。</p>`;
  bindFavRows(el);
  if (favourites.length) setPoll(pollFavs);
}

/* ---------- route search ---------- */
let searchQ = "";
function routeResults(q) {
  if (!q) return [];
  return routes.filter(r => r.route.startsWith(q))
    .sort((a, b) => (a.route === q ? 0 : 1) - (b.route === q ? 0 : 1) ||
      a.route.localeCompare(b.route, "en", { numeric: true }) ||
      a.service_type - b.service_type ||
      a.bound.localeCompare(b.bound)).slice(0, 60);
}
function renderSearch() {
  $("#title").textContent = "搜尋";
  const el = $("#view");
  const results = routeResults(searchQ);
  const nextChars = new Set(routes.filter(r => r.route.startsWith(searchQ) && r.route.length > searchQ.length)
    .map(r => r.route[searchQ.length]));
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")
    .filter(c => routes.some(r => r.route.includes(c)))
    .sort((a, b) => (nextChars.has(b) ? 1 : 0) - (nextChars.has(a) ? 1 : 0));
  const keyBtn = c => `<button data-key="${c}" ${nextChars.has(c) ? "" : "disabled"}>${c}</button>`;
  el.innerHTML = `
    <div class="searchBox">${searchQ ? esc(searchQ) : `<span class="ph">輸入路線，例如 259D</span>`}
      ${searchQ ? `<button class="clear" id="clearQ">✕</button>` : ""}</div>
    <div id="results">${results.map(r => `
      <button class="row" data-route="${esc(r.route)}|${r.bound}|${r.service_type}">
        <div class="routeNo">${esc(r.route)}</div>
        <div class="dest"><span class="to">往</span> <span class="name">${esc(r.dest_tc)}</span>
        ${r.service_type !== "1" ? `<div class="sub">由${esc(r.orig_tc)}開出</div>` : ""}</div>
        <span class="chev">›</span></button>`).join("") ||
      (searchQ ? `<p class="hint">無呢條路線</p>` : `<p class="hint">用下面鍵盤打路線號碼</p>`)}</div>
    <div class="keypadWrap"><div class="keypad">
      <div class="digits">${"123456789".split("").map(keyBtn).join("")}
        <button id="clearQ2">✕</button>${keyBtn("0")}<button id="backQ">⌫</button></div>
      <div class="letters">${letters.map(keyBtn).join("")}</div>
    </div></div>`;
  el.querySelectorAll("[data-key]").forEach(b => b.onclick = () => { searchQ += b.dataset.key; renderSearch(); });
  const clear = () => { searchQ = ""; renderSearch(); };
  if ($("#clearQ")) $("#clearQ").onclick = clear;
  $("#clearQ2").onclick = clear;
  $("#backQ").onclick = () => { searchQ = searchQ.slice(0, -1); renderSearch(); };
  el.querySelectorAll("[data-route]").forEach(b => b.onclick = () => {
    const [route, bound, svc] = b.dataset.route.split("|");
    const r = routes.find(x => x.route === route && x.bound === bound && x.service_type === svc);
    recents = [{ route, bound, svc, dest: r.dest_tc },
      ...recents.filter(x => !(x.route === route && x.bound === bound && x.svc === svc))].slice(0, 8);
    localStorage.setItem("recents", JSON.stringify(recents));
    go({ name: "route", route, bound, svc, tab: "search", back: { name: "search" } });
  });
}

/* ---------- route detail ---------- */
let map = null, mapKind = null, mapMarkers = [], routeLine = null, mapCollapsed = false, meMarker = null;
let routeCache = {}, mapRouteKey = null, markerByStop = {};
async function renderRoute() {
  const { route, bound, svc } = view;
  const info = routes.find(r => r.route === route && r.bound === bound && r.service_type === svc) || {};
  $("#title").textContent = `${route} 往 ${info.dest_tc || ""}`;
  const el = $("#view");
  const rKey = `${route}|${bound}|${svc}`;
  if (!routeCache[rKey]) el.innerHTML = `<p class="hint">載入中…</p>`;
  $("#swapBtn").onclick = () => {
    const other = routes.find(r => r.route === route && r.bound !== bound && r.service_type === svc) ||
                  routes.find(r => r.route === route && r.bound !== bound);
    if (other) go({ ...view, bound: other.bound, svc: other.service_type, selStop: null });
    else toast("呢條線只有一個方向");
  };
  let list = routeCache[rKey];
  if (!list) {
    try {
      const word = bound === "I" ? "inbound" : "outbound";
      list = (await fetchJSON(`${API}/route-stop/${route}/${word}/${svc}`)).data
        .sort((a, b) => a.seq - b.seq);
      routeCache[rKey] = list;
    } catch { el.innerHTML = `<p class="hint">攞唔到路線資料，請檢查網絡再試。</p>`; return; }
  }
  if (view.name !== "route") return;
  const seedRoute = seed.routes[`${route}|${bound}|${svc}`] || {};
  const codes = (seedRoute.c || "").split(","), fares = (seedRoute.f || "").split(",");
  const sel = view.selStop || (list[0] && list[0].stop);
  const keepWrap = (map && mapKind === "route" && mapRouteKey === rKey && !mapCollapsed)
    ? el.querySelector(".mapWrap") : null;
  el.innerHTML = `
    <div class="mapWrap routeMapWrap" ${mapCollapsed ? "hidden" : ""}><div id="map"></div>
      <div class="mapBtns"><button id="fitBtn">顯示全條路線</button>
      <button id="centreBtn">◎ 所選車站</button></div></div>
    <div style="text-align:right;padding:6px 10px 0">
      <button id="mapToggle" style="color:#546e7a;font-weight:700">${mapCollapsed ? "顯示地圖" : "收起地圖"}</button></div>
    <div class="timeline">${list.map((s, i) => {
      const code = codes[i] || stopCode(s.stop), fare = fares[i];
      return `<div><button class="tstop ${s.stop === sel ? "sel" : ""}" data-stop="${s.stop}">
        <span class="dotCol"><span class="dot"></span>${i < list.length - 1 ? `<span class="line"></span>` : ""}</span>
        <span class="tmain"><span class="tname">${i + 1}. ${esc(stopName(s.stop))}${code ? ` <span class="code">(${esc(code)})</span>` : ""}</span>
        ${fare && fare !== "0" ? `<div class="fare">車資: $${esc(fare)}</div>` : ""}
        ${s.stop === sel ? `<div class="etaFlex"><div class="etaRows" id="selEta"><div class="etaRow"><span class="rmk">載入中…</span></div></div>
          <button class="favChip ${isFav({ route, bound, svc, stop: s.stop }) ? "on" : ""}" id="favChip">
          ${isFav({ route, bound, svc, stop: s.stop }) ? "★ 已收藏" : "☆ 收藏"}</button></div>` : ""}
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
    toggleFav({ route, bound, svc, stop: sel, dest: info.dest_tc,
                stopName: stopName(sel), code: stopCode(sel) });
  };
  $("#mapToggle").onclick = () => {
    mapCollapsed = !mapCollapsed;
    if (mapCollapsed && map) { map.remove(); map = null; mapRouteKey = null; }
    renderRoute();
  };
  if (!mapCollapsed && window.L) initMap(list, sel, rKey);
  const poll = async () => {
    const cell = $("#selEta"); if (!cell) return;
    cell.innerHTML = etaRowsHTML(await routeEta(sel, route, bound, svc));
  };
  setPoll(poll);
  const selEl = el.querySelector(".tstop.sel");
  if (selEl && view.selStop && !view._scrolled) { view._scrolled = true; selEl.scrollIntoView({ block: "center" }); }
}
function addLocateBtn(wrapSel) {
  const wrap = document.querySelector(wrapSel); if (!wrap) return;
  const b = document.createElement("button");
  b.className = "locateBtn"; b.innerHTML = "<span></span>"; b.title = "我喺邊"; b.setAttribute("aria-label", "定位我喺邊");
  b.onclick = () => {
    const go = p => {
      userPos = p;
      if (meMarker) meMarker.remove();
      meMarker = L.circleMarker([p.lat, p.lon], { radius: 8, color: "#fff", weight: 3,
        fillColor: "#1a73e8", fillOpacity: 1 }).addTo(map)
        .bindTooltip("你", { permanent: true, direction: "top", interactive: false,
          className: "meLabel", offset: [0, -10] }).openTooltip();
      map.panTo([p.lat, p.lon], { animate: true });
    };
    if (userPos && mapKind === "near") return go(userPos);
    if (!navigator.geolocation) return;
    b.classList.add("busy");
    navigator.geolocation.getCurrentPosition(pos => {
      b.classList.remove("busy");
      go({ lat: pos.coords.latitude, lon: pos.coords.longitude });
    }, () => { b.classList.remove("busy"); }, { timeout: 15000, maximumAge: 60000, enableHighAccuracy: true });
  };
  wrap.appendChild(b);
}
let savedZoom = null;
function initMap(list, sel, rKey) {
  const selStop0 = stops.get(sel);
  if (map && mapKind === "route" && mapRouteKey === rKey && document.contains(map.getContainer())) {
    // Same route: keep the live map, just move smoothly to the new stop.
    for (const [stopId, m] of Object.entries(markerByStop)) {
      const on = stopId === sel;
      m.setStyle({ radius: on ? 9 : 5, color: on ? "#d9232e" : "#78909c",
        fillColor: on ? "#d9232e" : "#fff" });
      m.unbindTooltip();
      if (on) m.bindTooltip(esc(stopLabel(stopId)),
        { permanent: true, direction: "top", interactive: false, className: "stopLabel", offset: [0, -10] }).openTooltip();
    }
    if (selStop0) map.panTo([+selStop0.lat, +selStop0.long],
      { animate: true, duration: 0.7, easeLinearity: 0.25 });
    $("#fitBtn").onclick = () => map.fitBounds(routeLine.getBounds(), { padding: [20, 20] });
    $("#centreBtn").onclick = () => { if (selStop0) map.panTo([+selStop0.lat, +selStop0.long], { animate: true, duration: 0.7 }); };
    return;
  }
  if (map) { if (mapKind === "route") savedZoom = map.getZoom(); map.remove(); map = null; }
  mapKind = "route"; mapRouteKey = rKey; meMarker = null; markerByStop = {};
  map = L.map("map", { attributionControl: true });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(map);
  const pts = list.map(s => stops.get(s.stop)).filter(Boolean).map(s => [+s.lat, +s.long]);
  routeLine = L.polyline(pts, { color: "#d9232e", weight: 4 }).addTo(map);
  mapMarkers = list.map(s => {
    const st = stops.get(s.stop); if (!st) return null;
    const m = L.circleMarker([+st.lat, +st.long], {
      radius: s.stop === sel ? 9 : 5,
      color: s.stop === sel ? "#d9232e" : "#78909c",
      fillColor: s.stop === sel ? "#d9232e" : "#fff", fillOpacity: 1, weight: 2 }).addTo(map);
    if (s.stop === sel) m.bindTooltip(esc(stopLabel(s.stop)),
      { permanent: true, direction: "top", interactive: false, className: "stopLabel", offset: [0, -10] }).openTooltip();
    m.on("click", () => { view.selStop = s.stop; renderRoute(); });
    markerByStop[s.stop] = m;
    return m;
  });
  const selStop = stops.get(sel);
  if (selStop) map.setView([+selStop.lat, +selStop.long], savedZoom || 17);
  else if (pts.length) map.fitBounds(routeLine.getBounds());
  $("#fitBtn").onclick = () => map.fitBounds(routeLine.getBounds(), { padding: [20, 20] });
  $("#centreBtn").onclick = () => { if (selStop) map.panTo([+selStop.lat, +selStop.long], { animate: true }); };
  addLocateBtn(".mapWrap");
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
      nearbyList = [...stops.values()]
        .map(s => ({ ...s, dist: haversine(lat, lon, +s.lat, +s.long) }))
        .sort((a, b) => a.dist - b.dist).slice(0, 15);
      nearbySel = nearbyList[0] && nearbyList[0].stop;
      if (view.name === "nearby") renderNearby();
    };
    const onErr = err => {
      gpsError = err.code === 1
        ? "未有定位權限。手機設定 → 應用程式 → Chrome → 權限 → 位置 → 僅在使用時允許＋精確位置；再開 Chrome → ⋮ → 設定 → 網站設定 → 位置，確認無封鎖呢個網站。改完返嚟再試。"
        : err.code === 3
          ? "定位逾時（室內訊號弱）。去近窗邊或者室外再試，或者用車站搜尋打編號（例如 TM434）。"
          : "攞唔到定位，可以用車站搜尋打編號（例如 TM434）。";
      if (view.name === "nearby") renderNearby();
    };
    navigator.geolocation.getCurrentPosition(onPos, err => {
      if (err.code === 1) return onErr(err);
      // Second try: high accuracy, longer wait (indoor first fix can be slow)
      navigator.geolocation.getCurrentPosition(onPos, onErr,
        { timeout: 25000, maximumAge: 300000, enableHighAccuracy: true });
    }, { timeout: 12000, maximumAge: 300000 });
    return;
  }
  el.innerHTML = segHTML() + (gpsError
    ? `<p class="hint">${esc(gpsError)}<br><button class="removeBtn" id="retryGps">再試定位</button></p>`
    : `<div class="chips">${nearbyList.map(s =>
        `<button data-chip="${s.stop}" class="${s.stop === nearbySel ? "active" : ""}">${esc(stopCode(s.stop) || s.name_tc)}</button>`).join("")}</div>
       <div class="mapWrap"><div id="nearMap"></div></div>
       <div id="nearDist" class="nearDist"></div>
       <div id="stopList"></div>`);
  bindSeg(el);
  if (gpsError) { $("#retryGps").onclick = () => { gpsError = ""; nearbyList = null; nearMapView = null; renderNearby(); }; return; }
  el.querySelectorAll("[data-chip]").forEach(b => b.onclick = () => { nearbySel = b.dataset.chip; renderNearby(); });
  initNearMap();
  renderStopList($("#stopList"), nearbySel);
}
function fmtDist(m) { return m < 1000 ? `約 ${Math.round(m / 10) * 10} 米` : `約 ${(m / 1000).toFixed(1)} 公里`; }
function initNearMap() {
  const sel = nearbyList.find(s => s.stop === nearbySel);
  const dEl = $("#nearDist");
  if (sel && dEl) dEl.textContent = `你同 ${stopCode(sel.stop) || sel.name_tc} 直線距離${fmtDist(sel.dist)}`;
  if (!window.L || !userPos) return;
  if (map) { if (mapKind === "near") nearMapView = { center: map.getCenter(), zoom: map.getZoom() }; map.remove(); map = null; }
  mapKind = "near"; meMarker = null;
  map = L.map("nearMap", { attributionControl: true });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(map);
  const me = [userPos.lat, userPos.lon];
  L.circleMarker(me, { radius: 8, color: "#fff", weight: 3,
    fillColor: "#1a73e8", fillOpacity: 1 }).addTo(map)
    .bindTooltip("你", { permanent: true, direction: "top", interactive: false, className: "meLabel", offset: [0, -10] }).openTooltip();
  const pts = [me];
  nearbyList.slice(0, 10).forEach(s => {
    const p = [+s.lat, +s.long]; pts.push(p);
    const isSel = s.stop === nearbySel;
    const m = L.circleMarker(p, { radius: isSel ? 9 : 6,
      color: isSel ? "#d9232e" : "#5f7a89", weight: 2,
      fillColor: isSel ? "#d9232e" : "#fff", fillOpacity: 1 }).addTo(map);
    m.bindTooltip(esc(stopCode(s.stop) || s.name_tc),
      { permanent: true, direction: "top", interactive: false,
        className: isSel ? "nearLabel sel" : "nearLabel", offset: [0, -8] }).openTooltip();
    const hit = L.circleMarker(p, { radius: 20, stroke: false,
      fillColor: "#000", fillOpacity: 0 }).addTo(map);
    hit.on("click", () => { nearbySel = s.stop; renderNearby(); });
    m.on("click", () => { nearbySel = s.stop; renderNearby(); });
  });
  if (sel) {
    const p = [+sel.lat, +sel.long];
    if (!pts.includes(p)) pts.push(p);
    L.polyline([me, p], { color: "#1a73e8", weight: 3, dashArray: "6 6" }).addTo(map);
  }
  if (nearMapView) map.setView(nearMapView.center, nearMapView.zoom);
  else map.fitBounds(pts, { padding: [36, 36], maxZoom: 17 });
  map.on("moveend zoomend", () => { nearMapView = { center: map.getCenter(), zoom: map.getZoom() }; });
  addLocateBtn(".mapWrap");
}
async function renderStopList(container, stopId) {
  if (!container || !stopId) return;
  container.innerHTML = `<div class="stopBar">${esc(stopLabel(stopId))}</div><p class="hint">載入中…</p>`;
  const poll = async () => {
    const j = await fetchJSON(`${API}/stop-eta/${stopId}`);
    const groups = new Map();
    for (const raw of j.data || []) {
      const k = [raw.route, raw.dir, raw.service_type].join("|");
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
    pad = `<input class="nameInput" id="nameInput" placeholder="打站名一部分，例如 新屯門" value="${esc(nameQ)}">
           <p class="hint"><button class="removeBtn" id="toCode">用編號搜尋</button></p>`;
  } else if (codeQ.length < 2) {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    pad = `<div class="codeDisplay">請輸入車站號碼<b>${esc(codeQ) || "&nbsp;"}</b></div>
      <div class="keypadWrap"><div class="letterPad">
      ${letters.map(c => `<button data-key="${c}" ${next.has(c) ? "" : "disabled"}>${c}</button>`).join("")}
      <button class="wide" id="backQ">⌫</button></div></div>
      <p class="hint"><button class="removeBtn" id="toName">用站名搜尋</button></p>`;
  } else {
    pad = `<div class="codeDisplay">請輸入車站號碼<b>${esc(codeQ)}</b></div>
      <div class="keypadWrap"><div class="keypad"><div class="digits">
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
