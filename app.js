'use strict';
const HOLDINGS_KEY = 'inventory-pl.holdings.v1';
// v2: close-only cache. v1 could contain intraday latest-trade prices; discard it.
const QUOTE_CACHE_KEY = 'inventory-pl.quoteCache.v2';
const SESSION_KEY = 'inventory-pl.session.v1';
const LAST_FETCH_KEY = 'inventory-pl.lastFetchAt.v1';
const VIEWPOINTS_KEY = 'inventory-pl.viewpoints.v1'; // local only, never uploaded
const VP_SYNC_KEY = 'inventory-pl.viewpointKey.v1'; // sync key, local only
const GH_TOKEN_KEY = 'inventory-pl.githubToken.v1'; // fine-grained token, local only, never uploaded
const DEVICE_ID_KEY = 'inventory-pl.deviceId.v1';
const HOLDINGS_META_KEY = 'inventory-pl.holdingsMeta.v1'; // {updatedAt, baseUpdatedAt, dirty}
const SESSION_LABEL = { overnight: '夜盤', pre: '盤前', regular: '正常盤', after: '盤後' };
const SESSION_ORDER = ['overnight', 'pre', 'regular', 'after'];

function normalizeSymbol(s) { return String(s || '').trim().toUpperCase().replace(/\./g, '-'); }
function validPrice(v) { return Number.isFinite(v) && v > 0; }
function validateHolding(h) {
  const symbol = normalizeSymbol(h?.symbol);
  const shares = Number(h?.shares);
  const cost = Number(h?.cost);
  if (!/^[A-Z][A-Z0-9-]{0,11}$/.test(symbol)) throw new Error('股票代號格式不正確');
  if (!Number.isFinite(shares) || shares <= 0) throw new Error('股數要大於 0');
  if (!Number.isFinite(cost) || cost < 0) throw new Error('平均成本不能是負數');
  return { symbol, shares, cost };
}

function parseViewpoints(raw) {
  const arr = Array.isArray(raw) ? raw : raw?.viewpoints;
  if (!Array.isArray(arr)) return [];
  return arr.filter(v => v && typeof v.text === 'string' && v.text.trim())
    .map(v => ({ id: String(v.id || `${v.date || ''}-${Math.random().toString(36).slice(2, 8)}`),
      date: /^\d{4}-\d{2}-\d{2}$/.test(v.date || '') ? v.date : '',
      text: v.text.trim(), createdAt: v.createdAt || '',
      charts: Array.isArray(v.charts) ? v.charts.filter(c => c && c.ticker && Array.isArray(c.series) && c.series.length)
        .map(c => ({ ticker: String(c.ticker), avgCost: c.avgCost ?? null, support: c.support ?? null, resistance: c.resistance ?? null,
          series: c.series.filter(p => p && Number.isFinite(p.close)).map(p => ({ date: p.date || '', close: p.close, volume: p.volume || 0 })) })) : [] }))
    .sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt)); // newest first
}

// AES-GCM + PBKDF2-SHA256 envelope shared by viewpoints.enc.json and
// holdings.enc.json. Public files are ciphertext only; the key and the
// GitHub token live solely in this device's localStorage.
// Short link: ?c=<8-char code> (easy to type on a work PC) or legacy #k=<key>.
function parseSyncCode(search, hash) {
  const fromQuery = new URLSearchParams(search || '').get('c');
  if (fromQuery && /^[A-Za-z0-9]{8}$/.test(fromQuery.trim())) return fromQuery.trim();
  const m = String(hash || '').match(/[#&](?:k|c)=([^&]+)/);
  return m ? decodeURIComponent(m[1]).trim() : '';
}
const b64ToBytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const bytesToB64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
async function deriveSyncKey(keyText, salt, iterations, usages) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('這個瀏覽器不支援加解密');
  const material = await subtle.importKey('raw', new TextEncoder().encode(keyText.trim()), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iterations || 310000, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false, usages);
}
async function decryptJson(enc, keyText) {
  const derived = await deriveSyncKey(keyText, b64ToBytes(enc.salt), enc.iterations, ['decrypt']);
  const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(enc.iv) }, derived, b64ToBytes(enc.data));
  return JSON.parse(new TextDecoder().decode(plain));
}
async function encryptJson(obj, keyText) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const iterations = 310000;
  const derived = await deriveSyncKey(keyText, salt, iterations, ['encrypt']);
  const ct = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, derived, new TextEncoder().encode(JSON.stringify(obj)));
  return { v: 1, alg: 'AES-GCM', kdf: 'PBKDF2-SHA256', iterations, salt: bytesToB64(salt), iv: bytesToB64(iv), updatedAt: new Date().toISOString(), data: bytesToB64(ct) };
}
async function decryptViewpoints(enc, keyText) {
  return parseViewpoints(await decryptJson(enc, keyText));
}
// Holdings sync decision. local: {dirty, baseUpdatedAt} where baseUpdatedAt is
// the cloud version this device last applied or uploaded. cloud: payload or null.
function decideHoldingsSync(local, cloud) {
  if (!cloud) return local.dirty ? 'upload' : 'none';
  const cloudAt = cloud.updatedAt || '';
  const baseAt = local.baseUpdatedAt || '';
  if (cloudAt > baseAt) return local.dirty ? 'conflict' : 'apply-cloud';
  if (local.dirty) return 'upload';
  return 'uptodate';
}
function parseHoldingsPayload(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('雲端庫存格式不正確');
  return { holdings: parseHoldings(raw), updatedAt: raw.updatedAt || '', deviceId: raw.deviceId || '' };
}
// Merge synced + local manual viewpoints, newest first, deduped by text.
function mergeViewpoints(synced, local) {
  const seen = new Set();
  const out = [];
  for (const v of [...synced.map(v => ({ ...v, source: '同步' })), ...local.map(v => ({ ...v, source: '本機' }))]) {
    const sig = v.text.replace(/\s+/g, '');
    if (seen.has(sig)) continue;
    seen.add(sig); out.push(v);
  }
  return out.sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt));
}

function parseHoldings(raw) {
  const arr = Array.isArray(raw) ? raw : raw?.holdings;
  if (!Array.isArray(arr)) throw new Error('備份格式不正確');
  const bySymbol = new Map();
  for (const item of arr) { const h = validateHolding(item); bySymbol.set(h.symbol, h); }
  return [...bySymbol.values()];
}
function etParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(date);
  const o = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return { date: `${o.year}-${o.month}-${o.day}`, hour: +o.hour % 24, minute: +o.minute };
}
function sessionForEtTime(hour, minute) {
  const m = hour * 60 + minute;
  if (m >= 240 && m < 570) return 'pre';
  if (m >= 570 && m < 960) return 'regular';
  if (m >= 960 && m <= 1200) return 'after'; // 20:00 print is the after-hours close
  return 'overnight';
}
function addDaysEt(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
// Session end in ET wall-clock minutes, for the session instance a trade belongs to.
// overnight 20:00-04:00, pre 04:00-09:30, regular 09:30-16:00, after 16:00-20:00.
function sessionEndEt(session, tradeEt) {
  if (session === 'pre') return { date: tradeEt.date, minute: 570 };
  if (session === 'regular') return { date: tradeEt.date, minute: 960 };
  if (session === 'after') return { date: tradeEt.date, minute: 1200 };
  // overnight: evening trades end next morning 04:00; early-morning trades end that 04:00
  return tradeEt.hour >= 20
    ? { date: addDaysEt(tradeEt.date, 1), minute: 240 }
    : { date: tradeEt.date, minute: 240 };
}
function isSessionClosed(session, tradeEt, now) {
  const end = sessionEndEt(session, tradeEt);
  const n = etParts(now);
  const nowMinute = n.hour * 60 + n.minute;
  return n.date > end.date || (n.date === end.date && nowMinute >= end.minute);
}
// Close-only parsing: a price is stored only if its session has already closed.
// In-progress latest trades are reported as pending (metadata only, no price kept),
// never stored and never used for P/L. $0 and no-trade placeholders are rejected.
function parseRobinhoodQuote(symbol, q, now = new Date()) {
  if (!q || normalizeSymbol(q.symbol) !== normalizeSymbol(symbol)) return null;
  if (q.has_traded === false) return null;
  const sessions = {};
  const pendingSessions = [];
  const prev = parseFloat(q.previous_close);
  const previousClose = validPrice(prev) ? prev : null;
  const accept = (session, price, d) => {
    if (!validPrice(price) || Number.isNaN(d)) return;
    if (d.getTime() > now.getTime() + 5 * 60 * 1000) return; // future-dated: not trustworthy
    if (now.getTime() - d.getTime() > 10 * 24 * 3600 * 1000) return; // stale echo, not a session close
    const et = etParts(d);
    if (isSessionClosed(session, et, now)) {
      sessions[session] = { price, time: d.toISOString(), tradeDate: et.date, source: 'Robinhood 收盤價' };
    } else {
      pendingSessions.push({ session, tradeDate: et.date, time: d.toISOString() });
    }
  };
  accept('regular', parseFloat(q.last_trade_price),
    q.venue_last_trade_time ? new Date(q.venue_last_trade_time) : new Date(NaN));
  const nonReg = parseFloat(q.last_non_reg_trade_price ?? q.last_extended_hours_trade_price);
  if (q.venue_last_non_reg_trade_time) {
    const d = new Date(q.venue_last_non_reg_trade_time);
    if (!Number.isNaN(d)) {
      const et = etParts(d); const s = sessionForEtTime(et.hour, et.minute);
      // No-trade placeholder: source echoes previous close with a trade date on/before
      // the previous-close date. A genuine trade that day is sacrificed to the fallback
      // rather than risk inventing a session close that never traded.
      const placeholder = previousClose != null && nonReg === previousClose
        && q.previous_close_date && et.date <= q.previous_close_date;
      if (s !== 'regular' && !placeholder) accept(s, nonReg, d);
    }
  }
  if (!Object.keys(sessions).length && !pendingSessions.length && previousClose == null) return null;
  return { tradeDate: sessions.regular?.tradeDate || null, previousClose, previousCloseDate: q.previous_close_date || null, sessions, pendingSessions, fetchedAt: now.toISOString() };
}
function mergeQuote(base, extra) {
  if (!extra) return base || null;
  if (!base) { const { pendingSessions, ...rest } = extra; return rest; }
  const out = { ...base, sessions: { ...(base.sessions || {}) } };
  delete out.pendingSessions;
  for (const s of SESSION_ORDER) {
    const inc = extra.sessions?.[s];
    if (inc && validPrice(inc.price) && (!out.sessions[s] || inc.time >= out.sessions[s].time)) out.sessions[s] = inc;
  }
  if (validPrice(extra.previousClose) && (!out.previousCloseDate || (extra.previousCloseDate && extra.previousCloseDate >= out.previousCloseDate))) {
    out.previousClose = extra.previousClose; out.previousCloseDate = extra.previousCloseDate;
  }
  if (extra.tradeDate && (!out.tradeDate || extra.tradeDate >= out.tradeDate)) out.tradeDate = extra.tradeDate;
  return out;
}
function pickSession(quote, wanted) {
  const sessions = quote?.sessions || {};
  const available = SESSION_ORDER.filter(s => sessions[s] && validPrice(sessions[s].price));
  if (!available.length) return null;
  if (!wanted || wanted === 'auto') {
    const latest = available.map(s => ({ session: s, ...sessions[s] })).sort((a, b) => a.time < b.time ? -1 : 1).at(-1);
    return { ...latest, fallback: false };
  }
  if (sessions[wanted] && validPrice(sessions[wanted].price)) return { session: wanted, ...sessions[wanted], fallback: false };
  // Missing requested session: use the latest available price and say so.
  const latest = available.map(s => ({ session: s, ...sessions[s] })).sort((a, b) => a.time < b.time ? -1 : 1).at(-1);
  return { ...latest, fallback: true, requested: wanted };
}
function calcHolding(holding, quote, wantedSession) {
  const picked = pickSession(quote, wantedSession);
  if (!picked) return { holding, picked: null };
  const price = picked.price;
  const prev = validPrice(quote.previousClose) ? quote.previousClose : null;
  return {
    holding, picked, price,
    marketValue: price * holding.shares,
    unrealized: (price - holding.cost) * holding.shares,
    unrealizedPct: holding.cost > 0 ? (price / holding.cost - 1) * 100 : null,
    dayChange: prev ? price - prev : null,
    dayChangePct: prev ? (price / prev - 1) * 100 : null,
    dayPnl: prev ? (price - prev) * holding.shares : null,
    previousClose: prev,
  };
}


function parseSyncPayload(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('同步資料格式不正確');
  return {
    syncedAt: raw.syncedAt || '',
    holdings: parseHoldings(raw),
    quotes: raw.quotes && typeof raw.quotes === 'object' ? raw.quotes : {},
    viewpoints: parseViewpoints(raw),
  };
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseSyncCode, normalizeSymbol, validateHolding, parseHoldings, parseViewpoints, decryptViewpoints, decryptJson, encryptJson, decideHoldingsSync, parseHoldingsPayload, parseSyncPayload, mergeViewpoints, parseRobinhoodQuote, mergeQuote, pickSession, calcHolding, sessionForEtTime, isSessionClosed };
}

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  let holdings = [];
  let quoteCache = {};
  let syncedViewpoints = [];
  let syncedAt = '';
  const money = v => v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const signedMoney = v => v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${money(v)}`;
  const pct = v => v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
  const cls = v => v == null || v === 0 ? 'flat' : v > 0 ? 'up' : 'down';
  const fmtTime = iso => iso ? new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '—';
  const notice = msg => { $('notice').textContent = msg || ''; };
  const esc = t => String(t).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const syncKey = () => (localStorage.getItem(VP_SYNC_KEY) || '').trim();

  function loadCache() {
    try { holdings = parseHoldings(JSON.parse(localStorage.getItem(HOLDINGS_KEY) || '[]')); } catch { holdings = []; }
    try { quoteCache = JSON.parse(localStorage.getItem(QUOTE_CACHE_KEY) || '{}') || {}; } catch { quoteCache = {}; }
    syncedAt = localStorage.getItem(LAST_FETCH_KEY) || '';
    $('sessionSelect').value = localStorage.getItem(SESSION_KEY) || 'auto';
  }

  function chartSvg(c, big) {
    const pts = c.series; if (!pts.length) return '';
    const W = big ? 720 : 360, H = big ? 320 : 150, pad = 8, volH = H * 0.22;
    const closes = pts.map(p => p.close);
    let lo = Math.min(...closes), hi = Math.max(...closes);
    for (const v of [c.avgCost, c.support, c.resistance]) if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    if (hi === lo) { hi += 1; lo -= 1; }
    const x = i => pad + i * (W - 2 * pad) / Math.max(1, pts.length - 1);
    const y = v => pad + (hi - v) * (H - volH - 2 * pad) / (hi - lo);
    const vmax = Math.max(1, ...pts.map(p => p.volume || 0));
    const bw = Math.max(2, (W - 2 * pad) / pts.length * 0.6);
    const bars = pts.map((p, i) => `<rect x="${(x(i)-bw/2).toFixed(1)}" y="${(H - (p.volume||0)/vmax*volH).toFixed(1)}" width="${bw.toFixed(1)}" height="${((p.volume||0)/vmax*volH).toFixed(1)}" class="vol-bar"/>`).join('');
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.close).toFixed(1)}`).join(' ');
    const hline = (v, clsName, label) => Number.isFinite(v) ? `<line x1="${pad}" x2="${W-pad}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="${clsName}"/><text x="${W-pad}" y="${(y(v)-3).toFixed(1)}" text-anchor="end" class="chart-label">${label} ${v}</text>` : '';
    return `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="${esc(c.ticker)} 走勢圖">${bars}${hline(c.resistance,'line-resistance','壓力')}${hline(c.support,'line-support','支撐')}${hline(c.avgCost,'line-cost','成本')}<path d="${line}" class="price-line"/><text x="${pad}" y="${H-2}" class="chart-label">${esc(pts[0].date)}</text><text x="${W-pad}" y="${H-2}" text-anchor="end" class="chart-label">${esc(pts[pts.length-1].date)} 收 ${pts[pts.length-1].close}</text></svg>`;
  }
  function render() {
    const wanted = $('sessionSelect').value;
    localStorage.setItem(SESSION_KEY, wanted);
    $('emptyState').hidden = holdings.length > 0;
    const rows = holdings.map(h => calcHolding(h, quoteCache[h.symbol] || null, wanted));
    const priced = rows.filter(r => r.picked);
    const sum = key => priced.reduce((a, r) => a + (r[key] || 0), 0);
    $('totalValue').textContent = priced.length ? money(sum('marketValue')) : '—';
    const unreal = priced.length ? sum('unrealized') : null;
    const day = priced.some(r => r.dayPnl != null) ? sum('dayPnl') : null;
    $('totalUnrealized').textContent = signedMoney(unreal); $('totalUnrealized').className = cls(unreal);
    $('totalDay').textContent = signedMoney(day); $('totalDay').className = cls(day);
    $('priceState').textContent = holdings.length === 0 ? '尚未同步' : priced.length === holdings.length ? '已同步' : `${priced.length}/${holdings.length} 檔有價格`;
    $('priceMeta').textContent = syncedAt ? `同步時間 ${fmtTime(syncedAt)}（台灣時間）· 只抓收盤價` : '用專屬連結開啟後自動同步';
    $('holdings').innerHTML = rows.map(r => {
      const h = r.holding;
      if (!r.picked) return `<article class="holding"><div class="holding-head"><div><div class="symbol">${h.symbol}</div><div class="holding-meta">${h.shares} 股 · 平均成本 ${money(h.cost)}</div></div><div class="price"><strong>—</strong><div class="change flat">尚無收盤價</div></div></div><div class="session-line">這一盤還沒有收盤價，收盤後同步會帶過來。</div></article>`;
      const p = r.picked;
      const fallback = p.fallback ? `<span class="fallback">${SESSION_LABEL[p.requested]}尚未收盤或無成交，沿用${SESSION_LABEL[p.session]}收盤</span> · ` : '';
      return `<article class="holding">
        <div class="holding-head"><div><div class="symbol">${h.symbol}</div><div class="holding-meta">${h.shares} 股 · 平均成本 ${money(h.cost)}</div></div>
        <div class="price"><strong>${money(r.price)}</strong><div class="change ${cls(r.dayChange)}">${r.dayChange == null ? '—' : `${r.dayChange > 0 ? '+' : ''}${r.dayChange.toFixed(2)} (${pct(r.dayChangePct)})`}</div></div></div>
        <div class="grid">
          <div><span>市值</span><b>${money(r.marketValue)}</b></div>
          <div><span>未實現損益</span><b class="${cls(r.unrealized)}">${signedMoney(r.unrealized)} (${pct(r.unrealizedPct)})</b></div>
          <div><span>今日損益</span><b class="${cls(r.dayPnl)}">${signedMoney(r.dayPnl)}</b></div>
          <div><span>前一正常盤收盤</span><b>${money(r.previousClose)}</b></div>
        </div>
        <div class="session-line">${fallback}${SESSION_LABEL[p.session]}收盤價 · 價格時間 ${fmtTime(p.time)}（台灣時間）${p.tradeDate ? ` · 美股日期 ${p.tradeDate}` : ''} · 來源 ${p.source || '空間同步'}</div>
      </article>`;
    }).join('');
    $('vpList').innerHTML = syncedViewpoints.map((v, i) => `
      <article class="vp-item">
        <div class="vp-head"><strong>${esc(v.date || '未標日期')}${i === 0 ? ' · 最新' : ''}</strong></div>
        ${(v.charts || []).map((c, ci) => `<figure class="chart-fig"><figcaption>${esc(c.ticker)} 近 ${c.series.length} 日收盤與量（點圖放大）</figcaption><button type="button" class="chart-btn" data-vp="${i}" data-chart="${ci}" aria-label="放大 ${esc(c.ticker)} 圖表">${chartSvg(c, false)}</button></figure>`).join('')}
        <details ${i === 0 ? 'open' : ''}><summary>全文</summary><pre class="vp-text">${esc(v.text)}</pre></details>
      </article>`).join('');
  }

  let syncing = false;
  async function syncAll() {
    const key = syncKey();
    if (!key) { $('syncState').textContent = '請用專屬連結開啟一次，庫存、收盤價、作手觀點會自動同步，跟空間一樣。'; render(); return; }
    if (syncing) return;
    syncing = true;
    const btn = $('refreshBtn'); btn.disabled = true; btn.textContent = '同步中…';
    try {
      const r = await fetch(`https://raw.githubusercontent.com/ddrun27h/inventory-pl/main/sync.enc.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(`同步檔讀不到（${r.status}）`);
      const data = parseSyncPayload(await decryptJson(await r.json(), key));
      holdings = data.holdings; quoteCache = data.quotes; syncedViewpoints = data.viewpoints; syncedAt = data.syncedAt;
      try {
        localStorage.setItem(HOLDINGS_KEY, JSON.stringify(holdings));
        localStorage.setItem(QUOTE_CACHE_KEY, JSON.stringify(quoteCache));
        localStorage.setItem(LAST_FETCH_KEY, syncedAt);
      } catch {}
      $('syncState').textContent = `已同步（${fmtTime(syncedAt)}，台灣時間）：庫存 ${holdings.length} 檔、作手觀點 ${syncedViewpoints.length} 篇。改庫存請去空間改，這頁是只看的鏡像。`;
      notice('');
    } catch (e) {
      $('syncState').textContent = '同步失敗：請用專屬連結重新開啟，或檢查網路；目前顯示的是這台上次同步的資料。';
    } finally {
      syncing = false; btn.disabled = false; btn.textContent = '重新同步';
      render();
    }
  }

  function showPanel(name) {
    const vp = name === 'viewpoints';
    $('panelHoldings').hidden = vp; $('panelViewpoints').hidden = !vp;
    $('tabHoldings').classList.toggle('active', !vp); $('tabViewpoints').classList.toggle('active', vp);
    window.scrollTo(0, 0);
  }
  $('tabHoldings').onclick = () => showPanel('holdings');
  $('tabViewpoints').onclick = () => showPanel('viewpoints');
  let chartScrollY = 0;
  $('vpList').addEventListener('click', e => {
    const btn = e.target.closest('.chart-btn'); if (!btn) return;
    const c = syncedViewpoints[+btn.dataset.vp]?.charts?.[+btn.dataset.chart]; if (!c) return;
    chartScrollY = window.scrollY;
    $('chartDialogBody').innerHTML = `<h3>${esc(c.ticker)} 走勢圖</h3>${chartSvg(c, true)}`;
    history.pushState({ chart: true }, '');
    $('chartDialog').showModal();
  });
  $('chartDialog').addEventListener('close', () => {
    if (history.state?.chart) history.back();
    window.scrollTo(0, chartScrollY);
  });
  window.addEventListener('popstate', () => {
    if ($('chartDialog').open) { $('chartDialog').close(); window.scrollTo(0, chartScrollY); }
  });
  $('sessionSelect').onchange = render;
  $('refreshBtn').onclick = () => syncAll();
  function updateOfflineBanner() { $('offlineBanner').hidden = navigator.onLine; }
  window.addEventListener('online', updateOfflineBanner);
  window.addEventListener('offline', updateOfflineBanner);
  if ('serviceWorker' in navigator) {
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return; reloading = true; window.location.reload();
    });
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
        .then(reg => {
          reg.update().catch(() => {});
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') { reg.update().catch(() => {}); syncAll(); }
          });
        }).catch(() => {});
    });
  }
  // Short link ?c=<code> / personal link #k=<key>: store once, strip from URL.
  try {
    const code = parseSyncCode(location.search, location.hash);
    if (code) {
      localStorage.setItem(VP_SYNC_KEY, code);
      const params = new URLSearchParams(location.search); params.delete('c');
      const qs = params.toString();
      history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : ''));
    }
  } catch {}
  updateOfflineBanner();
  loadCache();
  render();
  syncAll();
}
