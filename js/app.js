import { $, esc, uid, dist, fmtDist, walkMin } from './util.js';
import { DAYS, nowInTz, statusOf, summarize, parseHours } from './hours.js';
import * as store from './store.js';
import { search, parseMapsUrl, simplify } from './geocode.js';
import { HELP, HELP_UPDATED } from './help.js';

const RADII = [0, 500, 1000, 2000, 5000, 10000];
const TZS = ['Asia/Tokyo', 'Europe/Berlin', 'Asia/Seoul', 'Asia/Taipei', 'Asia/Bangkok', 'Europe/Rome', 'Europe/Paris', 'Europe/London', 'America/New_York'];
let marks = store.jget('tm.marks', {});
const lastList = () => store.jget('tm.ui', {}).lastList;
const ui = store.jget('tm.ui', {});

const S = {
  data: { version: 1, trips: [], tags: [], places: [] }, from: '', tripId: null, edit: false,
  origin: ui.origin || null, gps: null, gpsMsg: '', list: 'all', kinds: new Set(), openOnly: false, visit: 'all', favStat: 'all', favAll: false,
  lastList: ui.lastList, radius: ui.radius || 0, view: 'list', expanded: null, sheet: null, saveSt: ''
};
let editOff = !!ui.editOff;  // 只在使用者手動切換時記住
const saveUi = () => store.jset('tm.ui', { origin: S.origin, radius: S.radius, tripId: S.tripId, editOff, lastList: S.lastList });

// ---------- 小工具 ----------
const trip = () => S.data.trips.find(t => t.id === S.tripId);
const tagOf = id => S.data.tags.find(t => t.id === id);
const placeOf = id => S.data.places.find(p => p.id === id);
const navUrl = p => `https://www.google.com/maps/dir/?api=1&destination=${p.addr ? encodeURIComponent(p.name + ' ' + p.addr) : p.lat + ',' + p.lng}&travelmode=walking`;
const mark = p => { const l = marks[p.id] || {}; return { visited: 'visited' in p ? !!p.visited : !!l.visited, want: 'want' in p ? !!p.want : !!l.want, review: 'review' in p ? (p.review || '') : (l.review || '') }; };
function setMark(p, patch) {
  if (S.edit) { Object.assign(p, patch); persist(); }
  else { marks[p.id] = { ...marks[p.id], ...patch }; store.jset('tm.marks', marks); }
}
const persist = () => store.scheduleSave(S.data);
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2400); }
const emojiOf = ids => ids.map(i => tagOf(i)).filter(Boolean).map(t => t.emoji).join('');

// 搜尋偏好中心：旅程基地點 → 旅程內店家的中心 → 目前出發點（不直接用 GPS，因為人不一定在旅程所在地）
function biasPt() {
  const t = trip(); if (!t) return originPt();
  if (t.anchors[0]) return t.anchors[0];
  const ps = S.data.places.filter(p => p.tripId === t.id && p.lat != null);
  if (ps.length) return { lat: ps.reduce((a, p) => a + p.lat, 0) / ps.length, lng: ps.reduce((a, p) => a + p.lng, 0) / ps.length };
  return originPt();
}
// 人離這個城市的店都超過 50 公里，就當作「還沒到」
function farFrom(t, g) { const ps = S.data.places.filter(p => p.tripId === t.id && p.lat != null); return ps.length > 0 && Math.min(...ps.map(p => dist(g, p))) > 50000; }
// 到了哪個城市就自動切過去（最近的店在 30 公里內）
function autoTrip() {
  if (!S.gps) return false; const t = trip(); if (t && !farFrom(t, S.gps)) return false;
  let best = null, bd = 30000;
  for (const x of S.data.trips) for (const p of S.data.places) if (p.tripId === x.id && p.lat != null) { const d = dist(S.gps, p); if (d < bd) { bd = d; best = x; } }
  if (!best || best.id === S.tripId) return false;
  S.tripId = best.id; S.list = 'all'; S.kinds.clear(); saveUi(); toast(`偵測到你在${best.name}，已切換`); return true;
}
function originPt() {
  const o = S.origin, t = trip();
  if (!o || !t) return null;
  if (o.type === 'gps') {
    if (!S.gps) { const a0 = t.anchors[0]; return a0 ? { lat: a0.lat, lng: a0.lng, label: a0.name, fallback: true } : null; }
    if (farFrom(t, S.gps)) { const a0 = t.anchors[0]; return a0 ? { lat: a0.lat, lng: a0.lng, label: a0.name, away: true } : null; }
    return { ...S.gps, label: '你現在的位置', here: true };
  }
  const a = t.anchors.find(x => x.id === o.id);
  return a ? { lat: a.lat, lng: a.lng, label: a.name } : null;
}

// ---------- 定位 ----------
function locate(cb) {
  if (!navigator.geolocation) { S.gpsMsg = '此裝置不支援定位'; render(); return; }
  S.gpsMsg = '定位中…'; render();
  navigator.geolocation.getCurrentPosition(pos => {
    S.gps = { lat: pos.coords.latitude, lng: pos.coords.longitude, at: Date.now() }; S.gpsShown = S.gps; S.gpsShownAt = Date.now();
    S.gpsMsg = ''; if (S.autoTrip) { S.autoTrip = false; autoTrip(); } cb ? cb() : render(); watchGps();
  }, err => {
    S.gpsMsg = err.code === 1 ? '定位被拒絕：到 iPhone 設定 → 隱私 → 定位服務允許 Safari / 本 App' : '定位失敗，先用飯店算距離';
    render();
  }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
}

// 開車、走路時跟著定位：移動超過 100 公尺、且離上次重排至少 20 秒，才重新排遠近
// （打開面板、正在打字、在大地圖時不重排，免得畫面跳掉；下一次定位更新再補）
let watchId = null;
function watchGps() {
  if (watchId != null || !navigator.geolocation || S.origin?.type !== 'gps' || document.visibilityState !== 'visible') return;
  watchId = navigator.geolocation.watchPosition(pos => {
    if (S.origin?.type !== 'gps') return stopGps();
    S.gps = { lat: pos.coords.latitude, lng: pos.coords.longitude, at: Date.now() };
    const moved = !S.gpsShown || dist(S.gpsShown, S.gps) > 100;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    if (!moved || S.sheet || typing || S.view === 'map' || S.view === 'fav' || Date.now() - (S.gpsShownAt || 0) < 20000) return;
    S.gpsShown = S.gps; S.gpsShownAt = Date.now(); S.gpsMsg = ''; render();
  }, () => {}, { enableHighAccuracy: true, maximumAge: 15000, timeout: 30000 });
}
function stopGps() { if (watchId != null) navigator.geolocation.clearWatch(watchId); watchId = null; }

// ---------- 主畫面 ----------
function filtered(o) {
  const t = trip(); const now = nowInTz(t.tz);
  let ps = S.data.places.filter(p => p.tripId === S.tripId && p.lat != null);
  if (S.list !== 'all') ps = ps.filter(p => p.tags.includes(S.list));
  if (S.kinds.size) ps = ps.filter(p => p.tags.some(x => S.kinds.has(x)));
  const q = (S.q || '').trim().toLowerCase();
  if (q) ps = ps.filter(p => [p.name, p.nameLocal, p.note, p.addr, ...p.tags.map(i => tagOf(i)?.label)].some(v => v && String(v).toLowerCase().includes(q)));
  ps = ps.map(p => ({ p, d: o ? dist(o, p) : null, st: statusOf(p.hours, now), m: mark(p) }));
  if (S.openOnly) ps = ps.filter(x => x.st.state === 'open' || x.st.state === 'closing');
  if (S.visit === 'unvisited') ps = ps.filter(x => !x.m.visited);
  if (S.visit === 'visited') ps = ps.filter(x => x.m.visited);
  if (S.visit === 'want') ps = ps.filter(x => x.m.want);
  if (S.radius && o) ps = ps.filter(x => x.d <= S.radius);
  ps.sort((a, b) => o ? a.d - b.d : a.p.name.localeCompare(b.p.name, 'zh-Hant'));
  return ps;
}

// 可愛小貓（純 SVG 手繪，不用外部圖片）
const CAT = (mood = 'happy') => `<svg class="cat" viewBox="0 0 120 110" aria-hidden="true">
  <path d="M22 44 L18 8 L48 28 Z" fill="#f4a15d" stroke="#5a3d2b" stroke-width="3" stroke-linejoin="round"/>
  <path d="M98 44 L102 8 L72 28 Z" fill="#f4a15d" stroke="#5a3d2b" stroke-width="3" stroke-linejoin="round"/>
  <path d="M26 30 L24 16 L38 26 Z M94 30 L96 16 L82 26 Z" fill="#ffc9b0"/>
  <ellipse cx="60" cy="62" rx="46" ry="40" fill="#f4a15d" stroke="#5a3d2b" stroke-width="3"/>
  <path d="M48 24 q4 8 0 14 M60 22 q0 9 0 15 M72 24 q-4 8 0 14" stroke="#d9783a" stroke-width="3.5" fill="none" stroke-linecap="round"/>
  <ellipse cx="60" cy="78" rx="26" ry="20" fill="#fff3e6"/>
  ${mood === 'wow'
    ? '<circle cx="42" cy="60" r="7" fill="#3b2a20"/><circle cx="78" cy="60" r="7" fill="#3b2a20"/><circle cx="44.5" cy="57.5" r="2.4" fill="#fff"/><circle cx="80.5" cy="57.5" r="2.4" fill="#fff"/>'
    : '<path d="M34 60 q8 -9 16 0 M70 60 q8 -9 16 0" stroke="#3b2a20" stroke-width="4" fill="none" stroke-linecap="round"/>'}
  <ellipse cx="30" cy="74" rx="7" ry="4.5" fill="#ff9aa2" opacity=".75"/><ellipse cx="90" cy="74" rx="7" ry="4.5" fill="#ff9aa2" opacity=".75"/>
  <path d="M56 70 h8 l-4 5 z" fill="#e2607a"/>
  <path d="M60 75 q-5 7 -11 3 M60 75 q5 7 11 3" stroke="#3b2a20" stroke-width="2.6" fill="none" stroke-linecap="round"/>
  <path d="M6 70 h18 M8 80 l17 -4 M114 70 h-18 M112 80 l-17 -4" stroke="#5a3d2b" stroke-width="2.4" stroke-linecap="round"/>
</svg>`;
const PAW = '<svg class="paw" viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="15.5" rx="5" ry="4.2"/><circle cx="5.5" cy="10" r="2.3"/><circle cx="9.5" cy="5.8" r="2.3"/><circle cx="14.5" cy="5.8" r="2.3"/><circle cx="18.5" cy="10" r="2.3"/></svg>';
const far = d => d > 2500 ? `${fmtDist(d)}・要搭車` : `${fmtDist(d)}・走 ${walkMin(d)} 分`;
// 最上面一張：離你最近、現在有開的店
function bestHtml(o, now) {
  if (!o) return '';
  const t = trip(), ps = S.data.places.filter(p => p.tripId === t.id && p.lat != null).map(p => ({ p, d: dist(o, p), st: statusOf(p.hours, now), m: mark(p) }));
  const isOpen = x => x.st.state === 'open' || x.st.state === 'closing';
  const byD = (a, b) => a.d - b.d;
  const x = ps.filter(isOpen).sort(byD)[0]; if (!x) return '';
  const lab = '離你最近、現在有開';
  return `<section class="best" data-id="${x.p.id}">
    <p class="bl">🟢 ${lab}</p>
    <div class="bm" data-act="detail">${thumbOf(x.p)}<div><h3>${esc(x.p.name)}</h3><p class="meta">${esc(far(x.d))}</p><span class="st ${x.st.state}"><i></i>${esc(x.st.text)}</span></div></div>
    <a class="go" href="${navUrl(x.p)}" target="_blank" rel="noopener">${IC.nav}<small>導航</small></a>
  </section>`;
}
const greet = () => { const h = new Date().getHours(); return h < 10 ? '早安' : h < 14 ? '午安' : h < 18 ? '下午好' : '晚安'; };
const meal = () => { const h = new Date().getHours(); return h < 10 ? '早餐' : h < 15 ? '午餐' : h < 17 ? '點心' : h < 22 ? '晚餐' : '宵夜'; };
function daysTo(s) {
  if (!s) return null; const [y, m, d] = s.split('-').map(Number); const t = new Date(y, m - 1, d), n = new Date(); n.setHours(0, 0, 0, 0);
  return Math.round((t - n) / 86400000);
}
const tripEmoji = t => t.tz === 'Asia/Tokyo' ? '🗾' : t.tz === 'Asia/Seoul' ? '🇰🇷' : /^Europe/.test(t.tz) ? '🏰' : '🧋';

function render() {
  const root = $('#app'), t = trip();
  if (!t) {
    root.innerHTML = `<div class="empty">${CAT('wow')}<h1>美食地圖</h1><p>${S.edit ? '還沒有旅程，先建立一個吧。' : '還沒有資料。'}</p>
      ${S.edit ? '<button class="btn pri" data-act="trip-new">＋ 建立旅程</button>' : ''}
      <button class="btn" data-act="settings">⚙︎ 設定</button></div>`;
    return;
  }
  if (!S.edit) S.pendingView = false;
  const o = originPt(), list = filtered(o), now = nowInTz(t.tz);
  const pend = S.data.places.filter(p => (p.tripId === t.id || p.tripId == null) && p.lat == null);
  const lists = S.data.tags.filter(x => x.group === 'list');
  const used = new Set(S.data.places.filter(p => p.tripId === t.id).flatMap(p => p.tags));
  const kinds = S.data.tags.filter(x => x.group === 'kind' && (used.has(x.id) || S.kinds.has(x.id)));
  const hh = `${String(Math.floor(now.min / 60)).padStart(2, '0')}:${String(now.min % 60).padStart(2, '0')}`;
  const tab = S.view === 'fav' ? 'fav' : S.view === 'map' ? 'map' : 'home';
  const oLabel = o ? o.label : (S.origin?.type === 'gps' ? '我的位置' : '選擇出發點');
  // 首頁統計（這趟旅程全部的店，不受篩選影響）
  const all = S.data.places.filter(p => p.tripId === t.id && p.lat != null).map(p => ({ p, st: statusOf(p.hours, now), m: mark(p) }));
  const nOpen = all.filter(x => x.st.state === 'open' || x.st.state === 'closing').length, nWant = all.filter(x => x.m.want).length, nDone = all.filter(x => x.m.visited).length;
  const dl = daysTo(t.start);
  const extra = (S.visit !== 'all' && S.visit !== 'want' ? 1 : 0) + (S.radius ? 1 : 0);
  const pick = S.list !== 'all' ? S.list : (S.kinds.size === 1 ? [...S.kinds][0] : 'all');
  root.innerHTML = `
  ${store.PREVIEW ? '<div class="pv">試用版・只能看，不會改到你的資料</div>' : ''}
  <header class="top">
    ${CAT()}
    <div class="hello">
      <p class="hi">${greet()}，Julia！</p>
      <button class="orig ${o?.here ? 'here' : ''}" data-act="origin">${S.gpsMsg ? esc(S.gpsMsg) : o?.here ? '📡 已用你現在的位置排遠近' : o?.away ? `🏨 你還不在這裡，先從${esc(o.label)}算` : o ? `🏨 從${esc(o.label)}算遠近` : '📍 點這裡開定位'} ▾</button>
    </div>
    ${S.origin?.type === 'gps' ? `<button class="icon-btn" data-act="regps" aria-label="重新定位">${IC.locate}</button>` : ''}
    <button class="icon-btn" data-act="settings" aria-label="設定">${IC.gear}</button>
  </header>
  <nav class="trips"><button class="trip find" data-act="trips"><span>🔍</span><b>找城市</b><small>共 ${S.data.trips.length} 個</small></button>${S.data.trips.map(x => {
    const n = S.data.places.filter(p => p.tripId === x.id && p.lat != null).length;
    return `<button class="trip ${x.id === t.id ? 'on' : ''}" data-act="trip-pick" data-v="${x.id}"><span>${tripEmoji(x)}</span><b>${esc(x.name)}</b><small>${n} 間${x.id === t.id && dl != null && dl > 0 ? `・${dl} 天後出發` : ''}</small></button>`;
  }).join('')}${S.edit ? '<button class="trip add" data-act="trip-new"><span>＋</span><b>新城市</b></button>' : ''}</nav>
  ${tab !== 'home' ? '' : bestHtml(o, now)}
  ${tab === 'fav' ? '' : `
  <div class="quick">
    <button class="q q-open ${S.openOnly ? 'on' : ''}" data-act="t-open">🟢 只看有開 <b>${nOpen}</b></button>
    <button class="q q-spin" data-act="spin">🐾 幫我挑</button>
  </div>
  <nav class="kinds">
    <button class="${pick === 'all' ? 'on' : ''}" data-act="k-pick" data-v="all"><span>✨</span><small>全部</small></button>
    ${[...lists, ...kinds].map(k => `<button class="${pick === k.id ? 'on' : ''}" data-act="k-pick" data-v="${k.id}"><span>${k.emoji}</span><small>${esc(k.label)}</small></button>`).join('')}
  </nav>
  <div class="search">${IC.search}<input id="hq" type="search" placeholder="找店名" value="${esc(S.q || '')}" autocomplete="off">
    <button class="filt ${extra ? 'on' : ''}" data-act="filter" aria-label="更多篩選">${IC.filter}${extra ? `<i>${extra}</i>` : ''}</button></div>
  ${S.visit !== 'all' && S.visit !== 'want' || S.radius ? `<div class="chips">
    ${S.visit !== 'all' && S.visit !== 'want' ? `<button class="chip act" data-act="rm-visit">${VISIT[S.visit]} ✕</button>` : ''}
    ${S.radius ? `<button class="chip act" data-act="rm-rad">${fmtDist(S.radius)} 內 ✕</button>` : ''}
  </div>` : ''}`}
  <main>
    ${tab === 'fav' ? favHtml() : `
    ${S.pendingView || tab !== 'map' ? '' : '<div id="map" class="big"></div>'}
    <div class="sec"><h2>${PAW}${S.pendingView ? '待整理' : (o ? '由近到遠' : '店家')} <small id="cnt">${S.pendingView ? pend.length : list.length} 間</small></h2>
      ${S.edit ? `<button class="chip ${S.pendingView ? 'on' : ''}" data-act="pend">📥 待整理 ${pend.length}</button>` : ''}</div>
    <div class="cards" id="cards">${S.pendingView ? (pend.map(pcard).join('') || '<p class="muted pad">沒有待整理的店。</p>') : cardsHtml(list, t)}</div>`}
  </main>
  <nav class="tabbar">
    <button class="${tab === 'home' ? 'on' : ''}" data-act="view" data-v="list">${IC.home}<small>首頁</small></button>
    <button class="${tab === 'map' ? 'on' : ''}" data-act="view" data-v="map">${IC.map}<small>大地圖</small></button>
    <button class="${tab === 'fav' ? 'on' : ''}" data-act="view" data-v="fav">${IC.heart}<small>我的收藏</small></button>
  </nav>
  ${S.edit ? '<button class="fab fab2" data-act="quick-new" aria-label="快速收藏">⚡</button><button class="fab" data-act="place-new" aria-label="新增店家">＋</button>' : ''}`;
  { const tr = root.querySelector('.trips'), on = tr?.querySelector('.trip.on'); if (on) tr.scrollLeft = Math.max(0, on.offsetLeft - tr.offsetLeft - 90); }
  if (tab !== 'fav' && !S.pendingView) drawMap(list, o);
}
function cardsHtml(list, t) {
  return list.length ? list.map(x => card(x)).join('') : `<p class="muted pad">${S.q ? '找不到符合的店家。' : S.data.places.some(p => p.tripId === t.id) ? '沒有符合條件的店家，放寬一下篩選看看。' : '這趟旅程還沒有店家。' + (S.edit ? '點右下角 ＋ 新增。' : '')}</p>`;
}
function refreshCards() {
  const t = trip(), o = originPt(), list = filtered(o), el = $('#cards'); if (!el || S.pendingView) return;
  el.innerHTML = cardsHtml(list, t); const c = $('#cnt'); if (c) c.textContent = `(${list.length})`;
  drawMap(list, o, true);
}

const svg = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const IC = {
  pin: svg('<path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="10" r="2.6"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  grid: svg('<rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="4" y="14" width="6" height="6" rx="1.5"/><rect x="14" y="14" width="6" height="6" rx="1.5"/>'),
  filter: svg('<path d="M4 6h16M7 12h10M10 18h4"/>'),
  home: svg('<path d="M3 11 12 4l9 7"/><path d="M5 10v10h14V10"/>'),
  map: svg('<path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="10" r="2.6"/>'),
  locate: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>'),
  heart: svg('<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>'),
  bookmark: svg('<path d="M6 3h12v18l-6-4-6 4z"/>'),
  nav: svg('<path d="M3 11 21 3l-8 18-2-8z"/>'),
  check: svg('<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>')
};

// 從剪貼簿帶入：可能是連結，也可能是「店名＋連結」（例如 Google 地圖分享文字）
function parseClip(t) {
  const url = (t.match(/https?:\/\/\S+/) || [''])[0];
  const name = t.replace(url, '').replace(/\s+/g, ' ').trim();
  return { url, name: name.length <= 60 ? name : '' };
}
// 把貼上的文字拆成「店名／地址／連結」（支援 Google 地圖分享文字：店名換行地址換行連結）
const ADDR_TW = /(\d{3,6}\s*)?(台灣|臺灣)?\s*[\u4e00-\u9fff]{2}[縣市][\u4e00-\u9fff]{1,4}[區鄉鎮市]/;
const looksAddr = l => ADDR_TW.test(l) || /〒\s*\d{3}-?\d{4}/.test(l) || /[都道府県].*[0-9０-９]/.test(l) || /[路街段巷弄]\s*[0-9０-９]+\s*號/.test(l);
function splitPaste(t) {
  const url = (t.match(/https?:\/\/\S+/) || [''])[0];
  const lines = t.replace(url, '').split(/\n+/).map(x => x.trim()).filter(Boolean);
  let name = '', addr = '';
  if (lines.length > 1) {
    const i = lines.findIndex(looksAddr);
    if (i >= 0) { addr = lines[i]; name = lines.filter((_, j) => j !== i)[0] || ''; } else name = lines[0];
  } else if (lines.length) {
    const l = lines[0], m = l.match(ADDR_TW);
    if (m && m.index > 0) { name = l.slice(0, m.index).trim(); addr = l.slice(m.index).trim(); }
    else if (looksAddr(l)) addr = l; else name = l;
  }
  return { url, name: name.length <= 60 ? name : '', addr };
}
// 搜尋用：去掉郵遞區號、「台灣」、日本郵遞區號
const cleanAddr = a => a.replace(/^\s*〒?\s*\d{3}-?\d{4}\s*/, '').replace(/^\s*\d{3,6}\s*/, '').replace(/^(台灣|臺灣|日本)[、,\s]*/, '').trim();

async function readClip(manual) {
  const sh = S.sheet; if (!sh || sh.type !== 'quick') return;
  try {
    const t = ((await navigator.clipboard.readText()) || '').trim();
    if (!t) { if (manual) toast('剪貼簿是空的'); return; }
    const c = parseClip(t);
    if (!c.url && !manual) return;
    if (S.sheet !== sh) return;
    if (c.url) sh.F.srcUrl = c.url;
    if (c.name && !sh.F.name.trim()) sh.F.name = c.name;
    if (!c.url && !c.name) return;
    renderSheet(); toast('已從剪貼簿帶入');
  } catch { if (manual) toast('無法讀取剪貼簿，請長按輸入欄貼上'); }
}

async function pullInbox() {
  if (!S.edit || S.pulling) return;
  S.pulling = true;
  try {
    const items = await store.fetchInbox();
    if (!items.length) return;
    const have = new Set(S.data.places.map(p => p.inboxId).filter(Boolean));
    let n = 0;
    for (const it of items) {
      if (have.has(it.name)) continue;
      const c = parseClip(it.text.trim());
      S.data.places.push({ id: uid(), tripId: null, name: c.name || '（待命名）', lat: null, lng: null, tags: [S.lastList || 'food'], pending: true, srcUrl: c.url || undefined, hours: null, inboxId: it.name });
      n++;
    }
    S.afterSaved = () => store.deleteInbox(items);
    if (n) { persist(); render(); toast(`收到 ${n} 筆新收藏（在「📥 待整理」）`); } else store.deleteInbox(items);
  } finally { S.pulling = false; }
}

function pcard(p) {
  return `<article class="card" data-id="${p.id}">
    <h3 class="serif" style="font-size:19px">📥 ${esc(p.name)}</h3>
    ${p.tripId == null ? '<p class="sub">收件匣（補資料時會放進目前旅程）</p>' : ''}
    ${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}
    <div class="r3"><button class="btn pri" data-act="place-edit">補資料</button>
      ${p.srcUrl ? `<a class="btn" href="${esc(p.srcUrl)}" target="_blank" rel="noopener">原貼文 ↗</a>` : ''}
      <button class="btn danger" data-act="pend-del">刪除</button></div></article>`;
}

// 新增類型沒給 emoji 時，依名稱猜一個
const EMO = [[/韓/, '🍲'], [/火鍋|鍋/, '🍲'], [/炒/, '🥘'], [/拉麵|麵/, '🍜'], [/壽司|生魚/, '🍣'], [/日式|定食|便當/, '🍱'], [/燒肉|牛排|牛/, '🥩'], [/燒烤|串/, '🍢'],
  [/義|義大利|pasta/i, '🍝'], [/披薩|pizza/i, '🍕'], [/漢堡|美式/, '🍔'], [/早午|鬆餅/, '🥞'], [/咖啡/, '☕'], [/甜|蛋糕/, '🍰'], [/冰/, '🍧'], [/茶|飲/, '🧋'],
  [/麵包|烘焙|可頌/, '🥐'], [/海鮮|蝦/, '🦐'], [/素|沙拉/, '🥗'], [/酒|居酒屋/, '🍺'], [/泰|越|南洋/, '🍛'], [/飯/, '🍚'], [/衣|服飾/, '👗'], [/書/, '📚'], [/雜貨|選物/, '🧺'], [/景|拍照/, '📷'], [/住|飯店/, '🏨']];
const guessEmoji = t => (EMO.find(([r]) => r.test(t)) || [0, '📍'])[1];
function thumbOf(p) {
  const lt = p.tags.map(tagOf).find(t => t?.group === 'list'), kd = p.tags.map(tagOf).find(t => t?.group === 'kind');
  const e = kd && kd.emoji !== '🏷️' ? kd.emoji : lt?.emoji || '📍';
  return `<div class="thumb ${lt?.id === 'shop' ? 'shop' : 'food'}">${e}</div>`;
}
const safeUrl = u => /^https?:\/\//i.test(u || '') ? u.trim() : '';
function card({ p, d, st, m }) {
  const kinds = p.tags.map(tagOf).filter(x => x && x.group === 'kind'), lt = p.tags.map(tagOf).find(x => x?.group === 'list');
  const meta = [kinds.map(x => x.label).join('・') || lt?.label, d != null ? far(d) : ''].filter(Boolean).join('　');
  return `<article class="card ${m.visited ? 'done' : ''}" data-id="${p.id}">
    <div class="crow" data-act="detail">
      ${thumbOf(p)}
      <div class="cinfo">
        <h3>${esc(p.name)}${m.visited ? ' <span class="ok">✓ 吃過</span>' : ''}</h3>
        <p class="meta">${esc(meta)}</p>
        <span class="st ${st.state}"><i></i>${esc(st.text)}</span>
      </div>
    </div>
    <a class="go" href="${navUrl(p)}" target="_blank" rel="noopener" aria-label="導航到 ${esc(p.name)}">${IC.nav}<small>導航</small></a>
  </article>`;
}

// 店家詳細（點卡片打開）：大按鈕，一眼就懂
function detailSheet() {
  const p = placeOf(S.sheet.F.id); if (!p) return '<p>找不到這間店</p>';
  const t = S.data.trips.find(x => x.id === p.tripId) || trip(), now = nowInTz(t.tz), st = statusOf(p.hours, now), m = mark(p), o = originPt();
  const kinds = p.tags.map(tagOf).filter(x => x && x.group === 'kind').map(x => x.emoji + ' ' + x.label);
  const d = o && p.lat != null ? dist(o, p) : null;
  return `<div class="dhead">${thumbOf(p)}<div><h2>${esc(p.name)}</h2>
    ${p.nameLocal && p.nameLocal !== p.name ? `<p class="muted">${esc(p.nameLocal)}</p>` : ''}
    <p class="muted">${esc([kinds.join('・'), d != null ? far(d) : ''].filter(Boolean).join('　'))}</p></div></div>
  <p class="st big ${st.state}"><i></i>${esc(st.text)}</p>
  <a class="btn pri wide big" href="${navUrl(p)}" target="_blank" rel="noopener">${IC.nav} 帶我去（Google 地圖）</a>
  <button class="btn big wide ${m.visited ? 'on-done' : ''}" data-act="visit" data-pid="${p.id}">${m.visited ? '✅ 吃過了（再按一下取消）' : '⬜ 我吃過了'}</button>
  ${m.visited ? `<input class="rv" data-act="review" data-pid="${p.id}" maxlength="80" placeholder="寫一句心得，例如：鰻魚超香！" value="${esc(m.review)}">` : ''}
  <dl class="info">
    ${p.note ? `<dt>📝 備註</dt><dd>${esc(p.note)}</dd>` : ''}
    ${p.hours ? `<dt>🕒 營業時間</dt><dd>${summarize(p.hours).map(esc).join('<br>')}</dd>` : ''}
    ${p.addr || p.address ? `<dt>📍 地址</dt><dd>${esc(p.addr || p.address)}</dd>` : ''}
  </dl>
  <div class="links">
    ${safeUrl(p.site) ? `<a class="btn" href="${esc(safeUrl(p.site))}" target="_blank" rel="noopener">🌐 官網</a>` : ''}
    ${p.gmapsUrl ? `<a class="btn" href="${esc(p.gmapsUrl)}" target="_blank" rel="noopener">⭐ 看評論</a>` : ''}
    ${p.srcUrl ? `<a class="btn" href="${esc(p.srcUrl)}" target="_blank" rel="noopener">📷 原貼文</a>` : ''}
    ${S.edit ? `<button class="btn" data-act="place-edit" data-pid="${p.id}">${IC.edit} 編輯</button>` : ''}
  </div>
  <button class="btn wide" data-act="close">關閉</button>`;
}

// 幫我選一間：從目前清單隨機挑，有開的優先
function spinSheet() {
  const F = S.sheet.F, p = F.id && placeOf(F.id);
  if (!p) return `<div class="spin">${CAT('wow')}<h2>這裡還沒有店可以選</h2><p class="muted">放寬篩選，或換個城市看看。</p></div><button class="btn wide" data-act="close">關閉</button>`;
  const t = trip(), st = statusOf(p.hours, nowInTz(t.tz)), o = originPt(), d = o ? dist(o, p) : null;
  const m = mark(p), why = [st.state === 'open' || st.state === 'closing' ? '現在有開' : '', F.i === 0 ? '離你近' : `第 ${F.i + 1} 個推薦`].filter(Boolean).join('、');
  return `<div class="spin">${CAT('wow')}
    <p class="muted">${esc(why)}，就去這間吧！</p>
    <div class="pickcard">${thumbOf(p)}<div><h2>${esc(p.name)}</h2><p class="st ${st.state}"><i></i>${esc(st.text)}</p>${d != null ? `<p class="muted">${far(d)}</p>` : ''}</div></div></div>
  ${`<a class="btn pri wide big" href="${navUrl(p)}" target="_blank" rel="noopener">${IC.nav} 就去這間</a>
  <div class="two"><button class="btn big" data-act="spin-next">${F.n > 1 ? '換下一間' : '只有這間'}</button><button class="btn big" data-act="detail" data-pid="${p.id}">看詳細</button></div>`}`;
}
// 幫我挑：現在有開、離你最近的先給，按「換下一間」就給下一個近的
function ranked() {
  const list = filtered(originPt()); const open = list.filter(x => x.st.state === 'open' || x.st.state === 'closing'), pool = open.length ? open : list;
  return pool.map(x => ({ id: x.p.id, s: x.d ?? 0 })).sort((a, b) => a.s - b.s).map(x => x.id);
}
function doSpin(next) {
  const r = ranked(); if (!r.length) return openSheet('spin', {});
  const i = next && S.sheet?.type === 'spin' ? ((S.sheet.F.i || 0) + 1) % r.length : 0;
  openSheet('spin', { id: r[i], i, n: r.length });
}

const VISIT = { all: '全部', unvisited: '還沒吃過', visited: '吃過了' };

// ---------- 我的收藏 ----------
function favHtml() {
  const all = S.data.places.filter(p => p.lat != null && p.tripId && (S.favAll || p.tripId === S.tripId)).map(p => ({ p, m: mark(p) }));
  const inList = all.filter(x => S.list === 'all' || x.p.tags.includes(S.list));
  const n = { all: inList.length, visited: inList.filter(x => x.m.visited).length, unvisited: inList.filter(x => !x.m.visited).length };
  const rows = inList.filter(x => S.favStat === 'all' || (S.favStat === 'unvisited' ? !x.m.visited : x.m[S.favStat]));
  const tname = id => S.favAll ? S.data.trips.find(t => t.id === id)?.name || '' : '';
  rows.sort((a, b) => (a.p.tripId === S.tripId ? -1 : 0) - (b.p.tripId === S.tripId ? -1 : 0) || a.p.name.localeCompare(b.p.name, 'zh-Hant'));
  const tile = (k, ic, lb) => `<button class="tile ${S.favStat === k ? 'on' : ''}" data-act="fav-stat" data-v="${k}"><span>${ic}</span><small>${lb}</small><b>${n[k]}</b></button>`;
  return `<div class="fscope"><button class="chip ${S.favAll ? '' : 'on'}" data-act="fav-all" data-v="0">📁 ${esc(trip().name)}</button><button class="chip ${S.favAll ? 'on' : ''}" data-act="fav-all" data-v="1">全部旅程</button></div>
  <div class="tiles">${tile('all', '⭐', '全部')}${tile('unvisited', '🍽️', '還沒吃過')}${tile('visited', '✅', '吃過了')}</div>
  <div class="favs">${rows.map(({ p, m }) => {
    const lt = p.tags.map(tagOf).find(t => t?.group === 'list'), kd = p.tags.map(tagOf).filter(t => t?.group === 'kind').map(t => t.label).join('・');
    return `<div class="frow ${m.visited ? 'done' : ''}" data-id="${p.id}">
      ${thumbOf(p)}
      <div class="ftx" data-act="fav-open"><b>${esc(p.name)}</b><small>${esc([kd, tname(p.tripId)].filter(Boolean).join('・'))}</small>
        <span class="badges">${lt ? `<em class="bd ${lt.id}">${esc(lt.label)}</em>` : ''}${m.visited ? '<em class="bd ok">去過</em>' : ''}</span></div>
    </div>`;
  }).join('') || '<p class="muted pad">這裡還沒有店家。</p>'}</div>`;
}

// ---------- 篩選頁 ----------
function filterSheet() {
  const F = S.sheet.F, t = trip();
  const used = new Set(S.data.places.filter(p => p.tripId === t.id).flatMap(p => p.tags));
  const kinds = S.data.tags.filter(x => x.group === 'kind' && used.has(x.id));
  const seg = (key, opts) => `<div class="chips wrap">${opts.map(([v, l]) => `<button class="chip ${F[key] === v ? 'on' : ''}" data-act="fs-set" data-k="${key}" data-v="${v}">${l}</button>`).join('')}</div>`;
  return `<div class="shead"><button class="link" data-act="close">取消</button><h2>篩選</h2><button class="link" data-act="fs-reset">重設</button></div>
  <div class="lab">營業狀態</div>${seg('open', [['0', '全部'], ['1', '🟢 營業中']])}
  <div class="lab">造訪狀態</div>${seg('visit', Object.entries(VISIT))}
  <div class="lab">類型（可複選）</div>
  ${kinds.length ? `<div class="kgrid">${kinds.map(k => `<button class="kbtn ${F.kinds.includes(k.id) ? 'on' : ''}" data-act="fs-kind" data-v="${k.id}"><span>${k.emoji}</span><small>${esc(k.label)}</small></button>`).join('')}</div>` : '<p class="muted small">這趟旅程的店還沒設類型。</p>'}
  <div class="lab">距離範圍</div>${seg('radius', [...RADII.slice(1).map(r => [String(r), fmtDist(r)]), ['0', '不限']])}
  ${originPt() ? '' : '<p class="muted small">（要先有定位或基地點，距離範圍才會生效）</p>'}
  <button class="btn pri wide" data-act="fs-apply">套用</button>`;
}

function saveText() { return { pending: '…', saving: '儲存中', saved: '☁︎ 已儲存', error: '⚠︎ 未儲存' }[S.saveSt] || ''; }
store.onStatus((st, msg) => {
  if (st === 'saved' && S.afterSaved) { const f = S.afterSaved; S.afterSaved = null; f(); }
  S.saveSt = st; const el = $('#savest'); if (el) { el.className = 'savest ' + st; el.textContent = saveText(); }
  if (st === 'error') toast(msg);
});

// ---------- 地圖 ----------
let map = null, leaflet = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve();
  return leaflet ||= new Promise((res, rej) => {
    if (!document.querySelector('link[href$="leaflet.css"]')) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'js/vendor/leaflet.css'; document.head.appendChild(l); }
    const s = document.createElement('script'); s.src = 'js/vendor/leaflet.js?r=' + Date.now(); s.onload = res; s.onerror = rej; document.head.appendChild(s);
  }).catch(e => { leaflet = null; throw e; });   // 失敗不要卡住，下次再試
}
const baseTiles = () => window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' });
async function drawMap(list, o) {
  const el = $('#map'); if (!el) return;
  try { await loadLeaflet(); } catch { try { await loadLeaflet(); } catch { el.innerHTML = '<p class="muted pad">地圖載入失敗（網路不穩）<br><button class="btn" data-act="map-retry">重試</button></p>'; return; } }
  if (!document.body.contains(el)) return;
  if (map) { map.remove(); map = null; }
  const L = window.L;
  map = L.map(el, { zoomControl: false, attributionControl: true }).setView([o?.lat ?? 0, o?.lng ?? 0], 14);
  baseTiles().addTo(map);
  const pts = [];
  list.forEach(x => {
    const first = tagOf(x.p.tags.find(i => tagOf(i)?.group === 'list'));
    const kd = tagOf(x.p.tags.find(i => tagOf(i)?.group === 'kind'));
    L.marker([x.p.lat, x.p.lng], { icon: L.divIcon({ className: '', html: `<div class="mpin ${first?.id === 'shop' ? 'shop' : 'food'}"><span>${kd && kd.emoji !== '🏷️' ? kd.emoji : first?.emoji || '📍'}</span></div>`, iconSize: [34, 42], iconAnchor: [17, 40], popupAnchor: [0, -36] }) })
      .addTo(map).bindPopup(`<div class="pop" data-id="${x.p.id}"><b>${esc(x.p.name)}</b><span class="st ${x.st.state}"><i></i>${esc(x.st.text)}</span><div><a class="pgo" href="${navUrl(x.p)}" target="_blank" rel="noopener">帶我去</a><button class="pmore" data-act="detail">詳細</button></div></div>`);
    pts.push([x.p.lat, x.p.lng]);
  });
  if (o) { L.circleMarker([o.lat, o.lng], { radius: 16, stroke: false, fillColor: '#2d6cdf', fillOpacity: .18 }).addTo(map); L.circleMarker([o.lat, o.lng], { radius: 7, color: '#fff', weight: 3, fillColor: '#2d6cdf', fillOpacity: 1 }).addTo(map); pts.push([o.lat, o.lng]); }
  if (pts.length > 1) map.fitBounds(pts, { padding: [30, 30], maxZoom: 16 });
  else if (pts.length === 1) map.setView(pts[0], 15);
}

// ---------- Sheet（浮動面板） ----------
function openSheet(type, F = {}) { S.sheet = { type, F }; renderSheet(); }
function closeSheet() { S.sheet = null; $('#sheet-root').innerHTML = ''; document.body.classList.remove('noscroll'); }
let pickMap = null;
function renderSheet() {
  const sh = S.sheet; if (!sh) return;
  const root = $('#sheet-root'), prev = root.querySelector('.sheet')?.scrollTop || 0;
  const body = { origin: originSheet, trips: tripsSheet, settings: settingsSheet, place: placeForm, anchor: anchorForm, filter: filterSheet, trip: tripForm, quick: quickForm, help: helpSheet, detail: detailSheet, spin: spinSheet }[sh.type];
  root.innerHTML = `<div class="backdrop" data-act="close"></div><div class="sheet" role="dialog">${sh.pick ? pickHtml() : body()}</div>`;
  document.body.classList.add('noscroll');
  const sc = root.querySelector('.sheet'); if (sc) sc.scrollTop = prev;
  if (sh.pick) initPick();
}

function originSheet() {
  const t = trip(), cur = S.origin;
  return `<h2>從哪裡出發？</h2>
  <button class="opt ${cur?.type === 'gps' ? 'on' : ''}" data-act="origin-gps">📡 <span>我的位置（GPS）</span></button>
  ${t.anchors.map(a => `<div class="opt ${cur?.type === 'anchor' && cur.id === a.id ? 'on' : ''}" data-act="origin-anchor" data-v="${a.id}">🏨 <span>${esc(a.name)}</span>
    ${S.edit ? `<button class="x" data-act="anchor-del" data-v="${a.id}" aria-label="刪除">✕</button>` : ''}</div>`).join('')}
  ${S.edit ? '<button class="opt add" data-act="anchor-new">＋ 新增基地點（飯店、車站…）</button>' : (t.anchors.length ? '' : '<p class="muted">這趟旅程還沒有基地點。</p>')}
  <button class="btn wide" data-act="close">關閉</button>`;
}

function helpSheet() {
  return `<h2>使用說明</h2><p class="muted small">最後更新：${HELP_UPDATED}</p>
  ${HELP.map((x, i) => `<details ${i === 0 ? 'open' : ''}><summary>${esc(x.title)}</summary><ol>${x.steps.map(t => `<li>${esc(t)}</li>`).join('')}</ol>${x.note ? `<p class="muted small">${esc(x.note)}</p>` : ''}</details>`).join('')}
  <button class="btn wide" data-act="close">關閉</button>`;
}

function tripsSheet() {
  return `<h2>要看哪個城市？</h2>
  <div class="search in">${IC.search}<input id="tq" type="search" placeholder="打城市名字，例如：台中" autocomplete="off"></div>
  <div id="tlist">${S.data.trips.map(t => {
    const ps = S.data.places.filter(p => p.tripId === t.id && p.lat != null);
    const near = S.gps && ps.length ? Math.min(...ps.map(p => dist(S.gps, p))) : null;
    return `<button class="opt ${t.id === S.tripId ? 'on' : ''}" data-act="trip-pick" data-v="${t.id}" data-n="${esc(t.name.toLowerCase())}">${tripEmoji(t)} <span>${esc(t.name)}<small>${ps.length} 間${near != null ? `・離你 ${fmtDist(near)}` : ''}</small></span>${t.id === S.tripId ? '<b>現在</b>' : ''}</button>`;
  }).join('')}<p id="tnone" class="muted pad" hidden>找不到這個城市</p></div>
  ${S.edit ? '<button class="opt add" data-act="trip-new">＋ 新城市</button><button class="opt add" data-act="trip-edit">✎ 修改目前城市</button>' : ''}
  <button class="btn wide" data-act="close">關閉</button>`;
}

function tripForm() {
  const F = S.sheet.F;
  return `<h2>${F.id ? '修改旅程' : '新旅程'}</h2>
  <label>名稱<input data-f="name" value="${esc(F.name)}" placeholder="例：北義自駕 2026/09"></label>
  <label>出發日（選填，首頁會倒數）<input data-f="start" type="date" value="${esc(F.start || '')}"></label>
  <label>當地時區（判斷營業用）<input data-f="tz" list="tzs" value="${esc(F.tz)}"><datalist id="tzs">${TZS.map(z => `<option value="${z}">`).join('')}</datalist></label>
  <div class="row2b"><button class="btn pri" data-act="trip-save">儲存</button><button class="btn" data-act="close">取消</button></div>`;
}

function settingsSheet() {
  const c = store.getCfg() || { ...store.guessRepo(), token: '' };
  const connected = store.hasToken();
  return `<h2>設定</h2>
  ${store.PREVIEW ? '<p class="pv in">這是試用版，只能看，設定和編輯請到正式版。</p>' : ''}
  ${connected ? `<button class="opt ${S.edit ? 'on' : ''}" data-act="toggle-edit">✎ <span>編輯模式<small>${S.edit ? '開著：可以新增、修改店家' : '關著：只看，不會改到資料'}</small></span><b>${S.edit ? '開' : '關'}</b></button>` : ''}
  ${S.edit ? '<button class="opt" data-act="trip-edit">🗓️ <span>修改這個城市<small>名稱、出發日</small></span></button>' : ''}
  <button class="opt" data-act="help">？ <span>使用說明</span></button>
  <p class="muted small">${connected ? '已連線 GitHub。' : '目前是檢視模式。只有你（管理者）需要連線才能新增／修改店家。'}</p>
  <details ${connected ? '' : 'open'}><summary>GitHub 連線（管理者用）</summary>
    <label>Owner<input data-f="owner" value="${esc(c.owner)}" autocapitalize="off"></label>
    <label>Repo<input data-f="repo" value="${esc(c.repo)}" autocapitalize="off"></label>
    <label>Branch<input data-f="branch" value="${esc(c.branch || 'main')}" autocapitalize="off"></label>
    <label>Token（Contents 讀寫）<input data-f="token" type="password" value="${esc(c.token)}" autocomplete="off"></label>
    <div class="row2b"><button class="btn pri" data-act="cfg-save">儲存並連線</button>${connected ? '<button class="btn" data-act="cfg-clear">中斷連線</button>' : ''}</div>
    ${connected ? '<button class="btn wide" data-act="cfg-copytoken">📋 複製 Token（做捷徑用）</button><button class="btn wide" data-act="cfg-copyapi">📋 複製捷徑用網址</button>' : ''}
    ${connected ? '<button class="btn wide" data-act="cfg-link">🔗 複製「新裝置設定連結」</button><p class="muted small">連結含 Token，等同密碼，只傳給自己，用完刪除訊息。</p>' : ''}
  </details>
  <p class="muted small">資料來源：${{ api: 'GitHub（最新）', site: '網站', cache: '本機快取（離線）' }[S.from] || '—'}　・　「去過」與短評：${S.edit ? '寫入雲端' : '只存在這支手機'}</p>
  <button class="btn wide" data-act="close">關閉</button>`;
}

// 位置選擇區塊（店家與基地點共用）
function locBlock(F) {
  return `<div class="loc">
    ${F.lat != null ? `<div class="okbox">📍 已定位　<small>${esc((F.address || '').slice(0, 44)) || F.lat.toFixed(5) + ', ' + F.lng.toFixed(5)}</small></div>` : '<div class="warnbox">尚未設定位置</div>'}
    <div class="row"><input data-f="q" placeholder="搜尋店名或地址（日文更準）" value="${esc(F.q || '')}"><button class="btn" data-act="loc-search">搜尋</button></div>
    ${F.busy ? '<p class="muted">搜尋中…</p>' : ''}
    ${F.results ? `<ul class="results">${F.results.map((r, i) => `<li data-act="loc-pick" data-i="${i}"><b>${esc(r.name)}</b><small>${esc(r.address)}</small></li>`).join('') || '<li class="muted">找不到，換個關鍵字，或用下面的方式</li>'}</ul>` : ''}
    <div class="row"><button class="btn" data-act="loc-gps">用目前位置</button><button class="btn" data-act="loc-map">地圖點選</button></div>
    <div class="row"><input data-f="gurl" placeholder="或貼上座標／Google 地圖連結" value="${esc(F.gurl || '')}"><button class="btn" data-act="loc-url">解析</button></div>
  </div>`;
}

function placeForm() {
  const F = S.sheet.F, tags = S.data.tags;
  const lists = tags.filter(t => t.group === 'list'), kinds = tags.filter(t => t.group === 'kind');
  return `<h2>${F.id ? '編輯店家' : '新增店家'}</h2>
  <p class="muted small">貼上地址（可以連店名、Google 地圖分享的文字一起貼），按搜尋就好。</p>
  <div class="row"><input data-f="q" placeholder="貼上地址或店名＋地址" value="${esc(F.q || '')}"><button class="btn pri" data-act="loc-search">搜尋</button></div>
  <button class="btn wide" data-act="place-paste">📋 從剪貼簿貼上並搜尋</button>
  ${F.busy ? '<p class="muted">搜尋中…</p>' : ''}
  ${F.lat != null ? `<div class="okbox">📍 已定位　<small>${esc((F.address || '').slice(0, 44)) || F.lat.toFixed(5) + ', ' + F.lng.toFixed(5)}</small></div>` : (F.results && !F.results.length ? '<div class="warnbox">找不到位置。可以直接儲存（會放進「📥 待整理」），或在下面「更多」用地圖點選。</div>' : '')}
  ${F.results && F.results.length > 1 ? `<details class="alts"><summary class="small">位置不對？看其他結果（${F.results.length}）</summary><ul class="results">${F.results.map((r, i) => `<li data-act="loc-pick" data-i="${i}" class="${r.lat === F.lat && r.lng === F.lng ? 'sel' : ''}"><b>${esc(r.name)}</b><small>${esc(r.address)}</small></li>`).join('')}</ul></details>` : ''}
  <label>店名<input data-f="name" value="${esc(F.name)}" placeholder="不填就用地址當名稱"></label>
  ${F.srcUrl ? `<p class="small"><a href="${esc(F.srcUrl)}" target="_blank" rel="noopener">看原貼文 ↗</a></p>` : ''}
  <div class="chips wrap">${lists.map(t => `<button class="chip ${F.list === t.id ? 'on' : ''}" data-act="f-list" data-v="${t.id}">${t.emoji} ${esc(t.label)}</button>`).join('')}</div>
  <div class="row2b"><button class="btn pri" data-act="place-save">儲存</button><button class="btn" data-act="close">取消</button></div>
  <button class="btn wide ghost" data-act="f-more">${F.more ? '收起 ▴' : '更多（類型、營業時間、備註、其他定位方式）▾'}</button>
  ${F.more ? `
  <label>地址（導航用「店名＋地址」找店）<input data-f="addr" value="${esc(F.addr)}" placeholder="例：台南市北區海安路三段926號"></label>
  <label>當地名稱（選填）<input data-f="nameLocal" value="${esc(F.nameLocal)}"></label>
  <label>官網（選填）<input data-f="site" value="${esc(F.site || '')}" placeholder="https://…" autocapitalize="off"></label>
  <div class="lab">其他定位方式</div>
  <div class="row"><button class="btn" data-act="loc-gps">用目前位置</button><button class="btn" data-act="loc-map">地圖點選</button></div>
  <div class="row"><input data-f="gurl" placeholder="貼上座標／Google 地圖連結" value="${esc(F.gurl || '')}"><button class="btn" data-act="loc-url">解析</button></div>
  <div class="lab">類型（可複選）</div>
  <div class="chips wrap">${kinds.map(t => `<button class="chip ${F.kinds.includes(t.id) ? 'on' : ''}" data-act="f-pkind" data-v="${t.id}">${t.emoji} ${esc(t.label)}</button>`).join('')}</div>
  <div class="row"><input data-f="newKind" placeholder="新增類型，如 🍣 壽司" value="${esc(F.newKind || '')}"><button class="btn" data-act="f-addkind">加入</button></div>
  <div class="lab">營業時間</div>
  <textarea data-f="hoursText" rows="3" placeholder="例：11:00-22:00　（可貼上 Google 地圖截圖用「原況文字」拷貝的營業時間）">${esc(F.hoursText)}</textarea>
  <div class="lab small">公休日（只填一個時段時用）</div>
  <div class="chips wrap">${[1, 2, 3, 4, 5, 6, 0].map(d => `<button class="chip ${F.closed.includes(d) ? 'on' : ''}" data-act="f-closed" data-v="${d}">${DAYS[d]}</button>`).join('')}</div>
  <div id="hp" class="hint">${hoursPreview(F)}</div>
  <label>備註（想吃什麼、注意事項）<input data-f="note" value="${esc(F.note)}"></label>
  <div class="row2b"><button class="btn pri" data-act="place-save">儲存</button><button class="btn" data-act="close">取消</button></div>` : ''}
  ${F.id ? `<button class="btn danger wide" data-act="place-del">${F.confirmDel ? '再按一次確定刪除' : '刪除這間店'}</button>` : ''}`;
}
function hoursPreview(F) {
  if (!F.hoursText?.trim()) return '不填也可以（就不會顯示營業狀態）';
  const w = parseHours(F.hoursText, F.closed);
  return w ? '✓ 辨識為：' + summarize(w).map(esc).join('；') : '⚠︎ 看不懂這個格式，請用 11:00-22:00，或貼上 Google 地圖的營業時間';
}
function quickForm() {
  const F = S.sheet.F, lists = S.data.tags.filter(t => t.group === 'list');
  return `<h2>⚡ 快速收藏</h2><p class="muted small">先複製貼文連結，再開這裡，會自動帶入。直接按「收藏」就好，店名可以不填。</p>
  <label>店名（或隨手備註）<input data-f="name" value="${esc(F.name)}" placeholder="例：台中 某某牛肉麵"></label>
  <div class="lab">貼文連結（選填）</div>
  <div class="row"><input data-f="srcUrl" value="${esc(F.srcUrl)}" placeholder="IG / FB / Threads 連結"><button class="btn" data-act="quick-paste">貼上</button></div>
  <div class="lab">清單</div>
  <div class="chips wrap">${lists.map(t => `<button class="chip ${F.list === t.id ? 'on' : ''}" data-act="f-list" data-v="${t.id}">${t.emoji} ${esc(t.label)}</button>`).join('')}</div>
  <div class="row2b"><button class="btn pri" data-act="quick-save">收藏</button><button class="btn" data-act="close">取消</button></div>`;
}
function anchorForm() {
  const F = S.sheet.F;
  return `<h2>新增基地點</h2>
  <label>名稱<input data-f="name" value="${esc(F.name)}" placeholder="例：心齋橋日航酒店"></label>
  <div class="lab">位置</div>${locBlock(F)}
  <div class="row2b"><button class="btn pri" data-act="anchor-save">儲存</button><button class="btn" data-act="close">取消</button></div>`;
}

function pickHtml() {
  return `<h2>在地圖上點選位置</h2><div id="pickmap"></div><p class="muted small">點一下地圖放置圖釘，可拖曳放大縮小。</p>
  <div class="row2b"><button class="btn pri" data-act="pick-ok">確定</button><button class="btn" data-act="pick-cancel">返回</button></div>`;
}
async function initPick() {
  const el = $('#pickmap'); if (!el) return;
  try { await loadLeaflet(); } catch { try { await loadLeaflet(); } catch { el.innerHTML = '<p class="muted pad">地圖載入失敗（網路不穩）<br><button class="btn" data-act="map-retry">重試</button></p>'; return; } }
  const F = S.sheet.F, L = window.L, o = originPt() || trip()?.anchors[0];
  const c = F.lat != null ? [F.lat, F.lng] : [o?.lat ?? 35.68, o?.lng ?? 139.76];
  if (pickMap) { pickMap.remove(); pickMap = null; }
  pickMap = L.map(el, { zoomControl: true }).setView(c, F.lat != null ? 17 : 15);
  baseTiles().addTo(pickMap);
  let mk = F.lat != null ? L.marker(c).addTo(pickMap) : null;
  pickMap.on('click', e => { if (mk) mk.setLatLng(e.latlng); else mk = L.marker(e.latlng).addTo(pickMap); S.sheet.picked = e.latlng; });
}

// ---------- 事件 ----------
const H = {
  close: () => closeSheet(),
  list: (el) => { S.list = el.dataset.v; render(); },
  filter: () => openSheet('filter', { open: S.openOnly ? '1' : '0', visit: S.visit, kinds: [...S.kinds], radius: String(S.radius || 0) }),
  'fs-set': (el) => { S.sheet.F[el.dataset.k] = el.dataset.v; renderSheet(); },
  'fs-kind': (el) => { const k = S.sheet.F.kinds, v = el.dataset.v, i = k.indexOf(v); i < 0 ? k.push(v) : k.splice(i, 1); renderSheet(); },
  'fs-reset': () => { Object.assign(S.sheet.F, { open: '0', visit: 'all', kinds: [], radius: '0' }); renderSheet(); },
  'fs-apply': () => { const F = S.sheet.F; S.openOnly = F.open === '1'; S.visit = F.visit; S.kinds = new Set(F.kinds); S.radius = +F.radius; saveUi(); closeSheet(); render(); },
  'rm-open': () => { S.openOnly = false; render(); },
  'rm-visit': () => { S.visit = 'all'; render(); },
  'rm-rad': () => { S.radius = 0; saveUi(); render(); },
  want: (el, id) => { const p = placeOf(el.dataset.pid || id), m = mark(p); setMark(p, { want: !m.want }); render(); if (S.sheet) renderSheet(); toast(m.want ? '已取消想去' : '❤️ 加到想去了'); },
  detail: (el, id) => openSheet('detail', { id: el.dataset.pid || id }),
  spin: () => doSpin(false),
  'spin-next': () => doSpin(true),
  'want-only': () => { S.visit = S.visit === 'want' ? 'all' : 'want'; render(); },
  't-open': () => { S.openOnly = !S.openOnly; render(); },
  't-want': () => { S.visit = S.visit === 'want' ? 'all' : 'want'; render(); },
  'k-pick': (el) => { const v = el.dataset.v, tg = tagOf(v); S.kinds.clear(); S.list = 'all'; if (v !== 'all') { if (tg?.group === 'list') S.list = v; else S.kinds.add(v); } render(); },
  'map-retry': () => S.sheet ? renderSheet() : render(),
  'fav-all': (el) => { S.favAll = el.dataset.v === '1'; render(); },
  'fav-stat': (el) => { S.favStat = el.dataset.v; render(); },
  'fav-open': (el, id) => openSheet('detail', { id }),
  'f-kind': (el) => { const v = el.dataset.v; S.kinds.has(v) ? S.kinds.delete(v) : S.kinds.add(v); render(); },
  view: (el) => { S.view = el.dataset.v; render(); },
  expand: (el, id) => { S.expanded = S.expanded === id ? null : id; render(); },
  visit: (el, id) => { const p = placeOf(el.dataset.pid || id), m = mark(p); setMark(p, { visited: !m.visited }); render(); if (S.sheet) renderSheet(); if (!m.visited) toast('✅ 記下來了，可以寫一句心得'); },
  regps: (el, id, e) => { e.stopPropagation(); locate(); },
  origin: () => openSheet('origin'),
  'origin-gps': () => { S.origin = { type: 'gps' }; saveUi(); closeSheet(); locate(); },
  'origin-anchor': (el) => { S.origin = { type: 'anchor', id: el.dataset.v }; stopGps(); saveUi(); closeSheet(); render(); },
  trips: () => openSheet('trips'),
  'trip-pick': (el) => { S.tripId = el.dataset.v; S.list = 'all'; S.kinds.clear(); S.origin = defaultOrigin(); saveUi(); closeSheet(); render(); if (S.origin.type === 'gps') locate(); },
  'toggle-edit': () => { S.edit = !S.edit; editOff = !S.edit; saveUi(); render(); if (S.sheet) renderSheet(); toast(S.edit ? '編輯模式：修改會存到雲端' : '檢視模式'); },
  help: () => openSheet('help'),
  settings: () => openSheet('settings', { ...(store.getCfg() || store.guessRepo()) }),

  // 旅程
  'trip-new': () => openSheet('trip', { name: '', tz: 'Asia/Tokyo' }),
  'trip-edit': () => { const t = trip(); openSheet('trip', { id: t.id, name: t.name, tz: t.tz, start: t.start || '' }); },
  'trip-save': () => {
    const F = S.sheet.F; if (!F.name.trim()) return toast('請輸入旅程名稱');
    try { new Intl.DateTimeFormat('en', { timeZone: F.tz.trim() }); } catch { return toast('時區格式不對，例：Asia/Tokyo'); }
    if (F.id) { const t = trip(); t.name = F.name.trim(); t.tz = F.tz.trim(); if (F.start) t.start = F.start; else delete t.start; }
    else { const t = { id: uid(), name: F.name.trim(), country: '', tz: F.tz.trim(), anchors: [], ...(F.start ? { start: F.start } : {}) }; S.data.trips.push(t); S.tripId = t.id; S.list = 'all'; S.kinds.clear(); S.origin = defaultOrigin(); }
    persist(); saveUi(); closeSheet(); render(); if (S.origin?.type === 'gps' && !S.gps) locate();
  },

  // 基地點
  'anchor-new': () => openSheet('anchor', { name: '', lat: null, lng: null, q: '' }),
  'anchor-save': () => {
    const F = S.sheet.F; if (!F.name.trim()) return toast('請輸入名稱'); if (F.lat == null) return toast('請先設定位置');
    const a = { id: uid(), name: F.name.trim(), lat: F.lat, lng: F.lng }; trip().anchors.push(a);
    S.origin = { type: 'anchor', id: a.id }; persist(); saveUi(); closeSheet(); render();
  },
  'anchor-del': (el, id, e) => {
    e.stopPropagation(); const t = trip(); t.anchors = t.anchors.filter(a => a.id !== el.dataset.v);
    if (S.origin?.id === el.dataset.v) S.origin = defaultOrigin(); persist(); saveUi(); renderSheet(); render(); if (S.origin?.type === 'gps' && !S.gps) locate();
  },

  // 店家
  'place-new': () => {
    const o = originPt();
    openSheet('place', { name: '', nameLocal: '', addr: '', lat: null, lng: null, address: '', list: S.list !== 'all' ? S.list : 'food', kinds: [], hoursText: '', closed: [], note: '', gmapsUrl: '', site: '', q: '', near: o });
  },
  'place-edit': (el, id) => {
    id = el.dataset.pid || id; const p = placeOf(id), lt = p.tags.find(i => tagOf(i)?.group === 'list');
    openSheet('place', { id, name: p.name, nameLocal: p.nameLocal || '', addr: p.addr || '', lat: p.lat, lng: p.lng, address: p.address || '', list: lt || 'food',
      srcUrl: p.srcUrl || '', kinds: p.tags.filter(i => tagOf(i)?.group === 'kind'), hoursText: p.hoursText || (p.hours ? summarize(p.hours).join('\n') : ''), closed: p.closed || [], note: p.note || '', gmapsUrl: p.gmapsUrl || '', site: p.site || '', more: p.lat != null, q: p.lat == null ? (p.addr || (p.name !== '（待命名）' ? p.name : '')) : '' });
  },
  'f-list': (el) => { S.sheet.F.list = el.dataset.v; renderSheet(); },
  'f-pkind': (el) => { const k = S.sheet.F.kinds, v = el.dataset.v; const i = k.indexOf(v); i < 0 ? k.push(v) : k.splice(i, 1); renderSheet(); },
  'f-closed': (el) => { const k = S.sheet.F.closed, v = +el.dataset.v; const i = k.indexOf(v); i < 0 ? k.push(v) : k.splice(i, 1); renderSheet(); },
  'f-addkind': () => {
    const F = S.sheet.F, raw = (F.newKind || '').trim(); if (!raw) return;
    const m = raw.match(/^(\p{Extended_Pictographic}️?)\s*(.*)$/u);
    const tag = { id: uid(), label: (m ? m[2] : raw) || raw, emoji: m ? m[1] : guessEmoji(raw), group: 'kind' };
    S.data.tags.push(tag); F.kinds.push(tag.id); F.newKind = ''; persist(); renderSheet();
  },
  'place-save': () => {
    const F = S.sheet.F;
    const addr0 = (F.addr || '').trim() || (F.q || '').trim();
    if (!F.name.trim() || F.name.trim() === '（待命名）') F.name = addr0 ? cleanAddr(addr0).slice(0, 40) : '';
    if (!F.name.trim() && !F.srcUrl) return toast('請貼上地址或輸入店名');
    if (!F.name.trim()) F.name = '（待命名）';
    if (!(F.addr || '').trim() && looksAddr(addr0)) F.addr = addr0;
    const hours = F.hoursText.trim() ? parseHours(F.hoursText, F.closed) : null;
    if (F.hoursText.trim() && !hours) return toast('營業時間格式看不懂，請修正或清空');
    const base = F.id ? placeOf(F.id) : { id: uid(), tripId: S.tripId };
    Object.assign(base, { name: F.name.trim(), nameLocal: F.nameLocal.trim(), lat: F.lat, lng: F.lng, address: F.address, tags: [F.list, ...F.kinds],
      hours, hoursText: F.hoursText.trim(), closed: F.closed.slice(), note: F.note.trim(), tripId: base.tripId || S.tripId, addr: (F.addr || '').trim() || undefined, gmapsUrl: F.gmapsUrl || undefined, srcUrl: F.srcUrl || undefined, site: safeUrl(F.site) || undefined });
    delete base.sample; delete base.pending;
    if (F.lat == null) { base.lat = null; base.lng = null; base.pending = true; }
    if (!F.id) S.data.places.push(base);
    if (S.pendingView && !S.data.places.some(x => x.tripId === S.tripId && x.lat == null)) S.pendingView = false;
    persist(); closeSheet(); render(); toast(base.pending ? '已儲存到「📥 待整理」（還沒有位置）' : '已儲存');
  },
  'place-del': () => {
    const F = S.sheet.F; if (!F.confirmDel) { F.confirmDel = true; return renderSheet(); }
    S.data.places = S.data.places.filter(p => p.id !== F.id); persist(); closeSheet(); render();
  },

  // 快速收藏
  pend: () => { S.pendingView = !S.pendingView; render(); pullInbox(); },
  'quick-new': () => {
    openSheet('quick', { name: '', srcUrl: '', list: S.list !== 'all' ? S.list : (S.lastList || 'food') });
    readClip();
  },
  'quick-paste': () => readClip(true),
  'quick-save': () => {
    const F = S.sheet.F, name = F.name.trim(), url = (F.srcUrl || '').trim();
    if (!name && !url) return toast('請輸入店名，或貼上連結');
    S.lastList = F.list; saveUi();
    S.data.places.push({ id: uid(), tripId: S.tripId, name: name || '（待命名）', lat: null, lng: null, tags: [F.list || 'food'], pending: true, srcUrl: url || undefined, hours: null });
    persist(); closeSheet(); render(); toast('已收藏，記得之後補資料');
  },
  'pend-del': (el, id) => { if (!confirm('刪除這筆待整理？')) return; S.data.places = S.data.places.filter(p => p.id !== id); persist(); render(); },

  // 位置選擇
  'loc-search': async () => {
    const F = S.sheet.F, isPlace = S.sheet.type === 'place', nm = (F.name || '').trim() === '（待命名）' ? '' : (F.name || '').trim();
    let q = ((F.q || '').trim() === '（待命名）' ? '' : (F.q || '').trim()) || (F.addr || '').trim() || nm; if (!q) return toast('請貼上地址或店名');
    if (isPlace) {
      const sp = splitPaste(q);
      if (sp.url) { const r = parseMapsUrl(sp.url); F.gmapsUrl = sp.url; if (r?.lat != null) { F.lat = r.lat; F.lng = r.lng; } if (r?.name && !nm) F.name = r.name; }
      if (sp.name && (!nm || nm === F.autoName)) { F.name = sp.name; F.autoName = sp.name; }
      if (sp.addr) F.addr = sp.addr;
      else if (/號|路|街|巷|段/.test(q) && !sp.name) F.addr = q;
      q = sp.addr ? cleanAddr(sp.addr) : (sp.name || q);
      if (sp.url && !sp.addr && !sp.name && F.lat != null) { F.q = ''; renderSheet(); return toast('已從連結取得位置'); }
    }
    F.busy = true; F.results = null; renderSheet();
    const near = biasPt();
    try {
      F.results = await search(q, near);
      const q2 = simplify(q);
      if (!F.results.length && q2 && q2 !== q) { F.results = await search(q2, near); if (F.results.length) toast('找不到門牌，先用路段位置（夠用了）'); }
    } catch { F.results = []; toast('搜尋失敗，請檢查網路'); }
    F.busy = false;
    if (isPlace && F.results.length) { const r = F.results[0]; F.lat = r.lat; F.lng = r.lng; F.address = r.address; }
    renderSheet();
  },
  'place-paste': async () => {
    try {
      const t = ((await navigator.clipboard.readText()) || '').trim();
      if (!t) return toast('剪貼簿是空的');
      S.sheet.F.q = t; H['loc-search']();
    } catch { toast('無法讀取剪貼簿，請長按搜尋欄貼上'); }
  },
  'f-more': () => { S.sheet.F.more = !S.sheet.F.more; renderSheet(); },
  'loc-pick': (el) => {
    const F = S.sheet.F, r = F.results[+el.dataset.i];
    F.lat = r.lat; F.lng = r.lng; F.address = r.address; if (S.sheet.type === 'place') return renderSheet(); if (!F.name.trim()) F.name = r.name; F.results = null; renderSheet();
  },
  'loc-gps': () => {
    const F = S.sheet.F;
    if (!navigator.geolocation) return toast('此裝置不支援定位');
    navigator.geolocation.getCurrentPosition(pos => { F.lat = pos.coords.latitude; F.lng = pos.coords.longitude; F.address = F.address || ''; renderSheet(); },
      () => toast('定位失敗，請允許定位權限'), { enableHighAccuracy: true, timeout: 12000 });
  },
  'loc-map': () => { S.sheet.pick = true; S.sheet.picked = null; renderSheet(); },
  'pick-ok': () => { const s = S.sheet; if (s.picked) { s.F.lat = s.picked.lat; s.F.lng = s.picked.lng; } s.pick = false; renderSheet(); },
  'pick-cancel': () => { S.sheet.pick = false; renderSheet(); },
  'loc-url': () => {
    const F = S.sheet.F, r = parseMapsUrl(F.gurl);
    if (!r) return toast('請貼上座標（如 23.0353, 120.1478）或以 http 開頭的連結');
    if (r.url) F.gmapsUrl = r.url;
    if (r.lat != null) { F.lat = r.lat; F.lng = r.lng; if (r.name && !F.name.trim()) F.name = r.name; toast(r.url ? '已從連結取得位置' : '已設定座標'); }
    else toast('短連結無法取得座標，已保存連結；請再用名稱搜尋或地圖點選');
    renderSheet();
  },

  // 設定
  'cfg-save': async () => {
    const F = S.sheet.F; const c = { owner: (F.owner ?? '').trim(), repo: (F.repo ?? '').trim(), branch: (F.branch ?? 'main').trim() || 'main', token: (F.token ?? '').trim() };
    if (!c.owner || !c.repo || !c.token) return toast('請填完整 Owner / Repo / Token');
    store.setCfg(c); editOff = false; await reload(); closeSheet(); S.edit = store.hasToken() && !S.loadErr; saveUi(); render();
    toast(S.loadErr ? S.loadErr : '已連線，可以編輯了');
  },
  'cfg-copytoken': async () => { try { await navigator.clipboard.writeText(store.getCfg().token); toast('已複製 Token，請馬上貼到捷徑'); } catch { toast('複製失敗'); } },
  'cfg-copyapi': async () => { try { await navigator.clipboard.writeText(store.apiBase()); toast('已複製網址'); } catch { toast('複製失敗'); } },
  'cfg-clear': () => { store.clearCfg(); S.edit = false; saveUi(); closeSheet(); render(); },
  'cfg-link': async () => {
    const c = store.getCfg(), b = btoa(unescape(encodeURIComponent(JSON.stringify(c)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const url = `${location.origin}${location.pathname}#setup=${b}`;
    try { await navigator.clipboard.writeText(url); toast('已複製設定連結'); } catch { prompt('複製這個連結：', url); }
  }
};

function defaultOrigin() { return { type: 'gps' }; }   // 預設用定位；定位不到或人不在這個城市才用飯店

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]'); if (!el || el.tagName === 'INPUT') return;
  const a = el.dataset.act, fn = H[a]; if (!fn) return;
  fn(el, el.closest('[data-id]')?.dataset.id, e);
});
document.addEventListener('input', e => {
  if (e.target.id === 'hq') { S.q = e.target.value; refreshCards(); return; }
  if (e.target.id === 'tq') {
    const q = e.target.value.trim().toLowerCase().replace(/臺/g, '台'); let n = 0;
    document.querySelectorAll('#tlist .opt').forEach(b => { const ok = !q || b.dataset.n.replace(/臺/g, '台').includes(q); b.hidden = !ok; if (ok) n++; });
    const no = $('#tnone'); if (no) no.hidden = n > 0; return;
  }
  const el = e.target; if (!el.dataset.f || !S.sheet) return;
  S.sheet.F[el.dataset.f] = el.value;
  if (el.dataset.f === 'hoursText') { const hp = $('#hp'); if (hp) hp.innerHTML = hoursPreview(S.sheet.F); }
});
document.addEventListener('change', e => {
  const el = e.target;
  if (el.dataset.act === 'review') { const id = el.dataset.pid || el.closest('[data-id]').dataset.id; setMark(placeOf(id), { review: el.value.trim() }); }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.dataset.f === 'q') { e.preventDefault(); H['loc-search'](); }
  if (e.key === 'Enter' && e.target.id === 'tq') { e.preventDefault(); document.querySelector('#tlist .opt:not([hidden])')?.click(); }
  if (e.key === 'Enter' && e.target.dataset.act === 'review') e.target.blur();
});

// ---------- 啟動 ----------
function handleSetupHash() {
  const m = location.hash.match(/^#setup=(.+)$/); if (!m) return;
  try {
    const j = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')))));
    if (j.owner && j.repo && j.token) store.setCfg({ owner: j.owner, repo: j.repo, branch: j.branch || 'main', token: j.token });
  } catch { /* 忽略壞連結 */ }
  history.replaceState(null, '', location.pathname);
}
async function reload() {
  const { data, from, error } = await store.load();
  S.loadErr = error;
  if (data) {
    S.data = data; S.from = from;
    // 依最新的解析規則重算營業時間（舊版存錯的會自動更正）
    for (const p of data.places) if (p.hoursText?.trim()) { const w = parseHours(p.hoursText, p.closed || []); if (w) p.hours = w; }
  }
  if (!trip()) S.tripId = S.data.trips[0]?.id || null;
}
async function boot() {
  handleSetupHash();
  S.tripId = ui.tripId || null;
  $('#app').innerHTML = '<div class="empty"><p class="muted">載入中…</p></div>';
  await reload();
  if (!S.data.trips.some(t => t.id === S.tripId)) S.tripId = S.data.trips[0]?.id || null;
  S.edit = store.hasToken() && !editOff && !S.loadErr;
  S.origin = defaultOrigin();   // 每次打開都先用定位
  S.autoTrip = true;
  render();
  if (S.loadErr) toast(S.loadErr);
  if (S.origin?.type === 'gps') locate();
  pullInbox();
  setInterval(() => { if (!S.sheet && document.visibilityState === 'visible') render(); }, 60000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return stopGps();   // 沒在看就不定位，省電
    if (!S.sheet) { pullInbox(); if (S.origin?.type === 'gps') locate(); else render(); } else watchGps();
  });
}
boot();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
