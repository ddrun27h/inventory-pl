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
      text: v.text.trim(), createdAt: v.createdAt || '' }))
    .sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt)); // newest first
}

// AES-GCM + PBKDF2-SHA256 envelope shared by viewpoints.enc.json and
// holdings.enc.json. Public files are ciphertext only; the key and the
// GitHub token live solely in this device's localStorage.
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

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { normalizeSymbol, validateHolding, parseHoldings, parseViewpoints, decryptViewpoints, decryptJson, encryptJson, decideHoldingsSync, parseHoldingsPayload, mergeViewpoints, parseRobinhoodQuote, mergeQuote, pickSession, calcHolding, sessionForEtTime, isSessionClosed };
}

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  let holdings = [];
  let viewpoints = []; // local manual entries
  let syncedViewpoints = [];
  let quoteCache = {};
  let editingSymbol = null;
  let holdingsMeta = { updatedAt: '', baseUpdatedAt: '', dirty: false };
  let deviceId = '';
  let pendingConflict = null; // {cloud, sha}
  let syncingHoldings = false;
  let uploadTimer = null;

  const money = v => v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const signedMoney = v => v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${money(v)}`;
  const pct = v => v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
  const cls = v => v == null || v === 0 ? 'flat' : v > 0 ? 'up' : 'down';
  const fmtTime = iso => iso ? new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '—';
  const notice = msg => { $('notice').textContent = msg || ''; };

  function loadLocal() {
    try { holdings = parseHoldings(JSON.parse(localStorage.getItem(HOLDINGS_KEY) || '[]')); } catch { holdings = []; }
    try { quoteCache = JSON.parse(localStorage.getItem(QUOTE_CACHE_KEY) || '{}') || {}; } catch { quoteCache = {}; }
    try { viewpoints = parseViewpoints(JSON.parse(localStorage.getItem(VIEWPOINTS_KEY) || '[]')); } catch { viewpoints = []; }
    deviceId = localStorage.getItem(DEVICE_ID_KEY) || '';
    if (!deviceId) { deviceId = `dev-${Math.random().toString(36).slice(2, 10)}`; try { localStorage.setItem(DEVICE_ID_KEY, deviceId); } catch {} }
    try {
      const meta = JSON.parse(localStorage.getItem(HOLDINGS_META_KEY) || 'null');
      if (meta) holdingsMeta = { updatedAt: meta.updatedAt || '', baseUpdatedAt: meta.baseUpdatedAt || '', dirty: !!meta.dirty };
      // Holdings that predate sync count as unuploaded local changes, so a
      // newer cloud copy prompts instead of silently overwriting them.
      else if (holdings.length) holdingsMeta = { updatedAt: '', baseUpdatedAt: '', dirty: true };
    } catch {}
    $('sessionSelect').value = localStorage.getItem(SESSION_KEY) || 'auto';
  }
  function saveMeta() { try { localStorage.setItem(HOLDINGS_META_KEY, JSON.stringify(holdingsMeta)); } catch {} }
  function saveHoldings(fromCloud = false) {
    localStorage.setItem(HOLDINGS_KEY, JSON.stringify(holdings));
    if (!fromCloud) {
      holdingsMeta = { ...holdingsMeta, updatedAt: new Date().toISOString(), dirty: true };
      saveMeta();
      scheduleHoldingsUpload();
    }
  }
  function saveViewpoints() { try { localStorage.setItem(VIEWPOINTS_KEY, JSON.stringify(viewpoints)); } catch {} }
  function saveCache() { try { localStorage.setItem(QUOTE_CACHE_KEY, JSON.stringify(quoteCache)); } catch {} }
  function quoteFor(symbol) { return quoteCache[symbol] || null; }

  // --- Holdings encrypted sync (holdings.enc.json, ciphertext only) ---
  const syncKey = () => (localStorage.getItem(VP_SYNC_KEY) || '').trim();
  const ghToken = () => (localStorage.getItem(GH_TOKEN_KEY) || '').trim();
  function setSyncState(msg) { const el = $('holdingsSyncState'); if (el) el.textContent = msg; }
  function updateSyncUi() {
    $('conflictActions').hidden = !pendingConflict;
    if (!syncKey() && !ghToken()) setSyncState('庫存同步未啟用：目前是本機模式。輸入作手觀點的同步鑰匙與 GitHub 權杖後，庫存會加密同步到你的其他裝置。');
    else if (!syncKey()) setSyncState('庫存同步未啟用：還缺同步鑰匙（在下面作手觀點區塊輸入），目前是本機模式。');
    else if (!ghToken()) setSyncState('只能讀取雲端庫存（已輸入鑰匙）；要把這台的修改上傳，還缺 GitHub 權杖。');
  }
  async function fetchCloudHoldings() {
    // Read path is the public raw ciphertext; decryption happens on-device.
    const r = await fetch(`https://raw.githubusercontent.com/ddrun27h/inventory-pl/main/holdings.enc.json?t=${Date.now()}`, { cache: 'no-store' });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`雲端庫存讀不到（${r.status}）`);
    return parseHoldingsPayload(await decryptJson(await r.json(), syncKey()));
  }
  async function uploadHoldings(force = false) {
    const token = ghToken();
    if (!token || !syncKey()) { updateSyncUi(); return false; }
    // Get current sha (and re-check for a newer cloud copy before writing).
    const api = 'https://api.github.com/repos/ddrun27h/inventory-pl/contents/holdings.enc.json';
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    let sha = null;
    const cur = await fetch(`${api}?ref=main`, { headers, cache: 'no-store' });
    if (cur.ok) {
      const curJson = await cur.json();
      sha = curJson.sha;
      if (!force) {
        const cloudText = new TextDecoder().decode(b64ToBytes((curJson.content || '').replace(/\n/g, '')));
        const cloud = parseHoldingsPayload(await decryptJson(JSON.parse(cloudText), syncKey()));
        if (decideHoldingsSync(holdingsMeta, cloud) === 'conflict') {
          pendingConflict = { cloud, sha };
          updateSyncUi();
          setSyncState(`雲端庫存較新（${fmtTime(cloud.updatedAt)}，另一台裝置），這台也有未上傳的修改。請選要用哪一份，不會默默覆蓋。`);
          return false;
        }
      }
    } else if (cur.status !== 404) {
      throw new Error(cur.status === 401 || cur.status === 403 ? '權杖無效或權限不足，請確認權杖只限 inventory-pl 且 Contents 可讀寫' : `GitHub 回應 ${cur.status}`);
    }
    const payload = { holdings, updatedAt: holdingsMeta.updatedAt || new Date().toISOString(), deviceId };
    const enc = await encryptJson(payload, syncKey());
    const body = { message: 'Update encrypted holdings', branch: 'main', content: bytesToB64(new TextEncoder().encode(JSON.stringify(enc, null, 2) + '\n')) };
    if (sha) body.sha = sha;
    const put = await fetch(api, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!put.ok) throw new Error(put.status === 401 || put.status === 403 ? '權杖無效或權限不足，請確認權杖只限 inventory-pl 且 Contents 可讀寫' : `上傳失敗（GitHub ${put.status}）`);
    holdingsMeta = { updatedAt: payload.updatedAt, baseUpdatedAt: payload.updatedAt, dirty: false };
    saveMeta();
    pendingConflict = null;
    updateSyncUi();
    setSyncState(`庫存已加密同步（${fmtTime(payload.updatedAt)}）。其他裝置打開頁面會自動抓最新版。`);
    return true;
  }
  function scheduleHoldingsUpload() {
    if (!ghToken() || !syncKey()) { updateSyncUi(); return; }
    clearTimeout(uploadTimer);
    uploadTimer = setTimeout(() => { syncHoldings().catch(e => setSyncState(`庫存同步失敗：${e.message}。修改還在這台裝置，稍後按「立即同步」再試。`)); }, 1500);
  }
  async function syncHoldings() {
    if (syncingHoldings) return;
    updateSyncUi();
    if (!syncKey()) return;
    syncingHoldings = true;
    try {
      const cloud = await fetchCloudHoldings();
      const decision = decideHoldingsSync(holdingsMeta, cloud);
      if (decision === 'apply-cloud') {
        holdings = cloud.holdings;
        holdingsMeta = { updatedAt: cloud.updatedAt, baseUpdatedAt: cloud.updatedAt, dirty: false };
        saveHoldings(true); saveMeta(); render();
        setSyncState(`已採用雲端較新的庫存（${fmtTime(cloud.updatedAt)}）。`);
        refresh();
      } else if (decision === 'conflict') {
        pendingConflict = { cloud, sha: null };
        updateSyncUi();
        setSyncState(`雲端庫存較新（${fmtTime(cloud.updatedAt)}，另一台裝置），這台也有未上傳的修改。請選要用哪一份，不會默默覆蓋。`);
      } else if (decision === 'upload') {
        if (ghToken()) await uploadHoldings();
        else setSyncState('這台有未上傳的庫存修改；輸入 GitHub 權杖後才能上傳同步。');
      } else if (cloud) {
        setSyncState(`庫存已同步（${fmtTime(cloud.updatedAt)}）。`);
      } else {
        setSyncState(ghToken() ? '雲端還沒有庫存；在這台新增或修改持股後會自動加密上傳。' : '雲端還沒有庫存；輸入權杖後，這台的庫存會加密上傳。');
      }
    } catch (e) {
      setSyncState(`庫存同步失敗：${e.message}。鑰匙不正確或網路問題時顯示本機庫存，不會覆蓋。`);
    } finally { syncingHoldings = false; }
  }

  async function fetchInstant(symbol) {
    const target = `https://api.robinhood.com/quotes/${encodeURIComponent(symbol.replace(/-/g, '.'))}/`;
    const attempts = [
      `https://api.allorigins.win/raw?url=${encodeURIComponent(target)}`,
      `https://api.allorigins.win/get?url=${encodeURIComponent(target)}`,
    ];
    let lastErr;
    for (const url of attempts) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        let data = await r.json();
        if (data && typeof data.contents === 'string') data = JSON.parse(data.contents);
        const parsed = parseRobinhoodQuote(symbol, data);
        if (!parsed) throw new Error('查不到這個代號的價格');
        quoteCache[symbol] = mergeQuote(quoteCache[symbol] || null, parsed);
        saveCache();
        return parsed;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('即時補抓失敗');
  }

  // Only symbols the user typed on this device are ever fetched.
  let fetching = false;
  async function refresh() {
    if (fetching) return;
    if (!holdings.length) { notice('先新增持股，再抓價格。'); render(); return; }
    if (!navigator.onLine) { notice('目前離線，顯示的是這台裝置上次的收盤價快取，不是新價。連上網路後再按「抓取價格」。'); render(); return; }
    fetching = true;
    const btn = $('refreshBtn');
    btn.disabled = true; btn.textContent = '抓取中…'; btn.setAttribute('aria-busy', 'true');
    notice(`抓取收盤價中…只抓你輸入的 ${holdings.length} 檔。`);
    const failures = [];
    const pending = [];
    try {
      await Promise.all(holdings.map(async h => {
        try {
          const parsed = await fetchInstant(h.symbol);
          for (const p of parsed.pendingSessions || []) pending.push(`${h.symbol} ${SESSION_LABEL[p.session]}`);
        } catch { failures.push(h.symbol); }
      }));
      const fetchedAt = new Date().toISOString();
      try { localStorage.setItem(LAST_FETCH_KEY, fetchedAt); } catch {}
      render();
      const okCount = holdings.length - failures.length;
      const parts = [`收盤價已更新，共 ${okCount} 檔。抓取時間 ${fmtTime(fetchedAt)}（台灣時間）。`];
      if (pending.length) parts.push(`${pending.join('、')}尚未收盤，不採用最新成交，沿用上一盤收盤。`);
      if (failures.length) parts.push(`${failures.join('、')}抓取失敗，沿用這台裝置上次的收盤價（沒有舊價的顯示尚無價格）。`);
      notice(parts.join(''));
    } finally {
      fetching = false;
      btn.disabled = false; btn.textContent = '抓取價格'; btn.removeAttribute('aria-busy');
    }
  }

  function render() {
    const wanted = $('sessionSelect').value;
    localStorage.setItem(SESSION_KEY, wanted);
    $('emptyState').hidden = holdings.length > 0;
    const rows = holdings.map(h => calcHolding(h, quoteFor(h.symbol), wanted));
    const priced = rows.filter(r => r.picked);
    const sum = key => priced.reduce((a, r) => a + (r[key] || 0), 0);
    $('totalValue').textContent = priced.length ? money(sum('marketValue')) : '—';
    const unreal = priced.length ? sum('unrealized') : null;
    const day = priced.some(r => r.dayPnl != null) ? sum('dayPnl') : null;
    $('totalUnrealized').textContent = signedMoney(unreal);
    $('totalUnrealized').className = cls(unreal);
    $('totalDay').textContent = signedMoney(day);
    $('totalDay').className = cls(day);
    $('priceState').textContent = holdings.length === 0 ? '尚無庫存' : priced.length === holdings.length ? '已更新' : `${priced.length}/${holdings.length} 檔有價格`;
    const lastFetchAt = localStorage.getItem(LAST_FETCH_KEY);
    $('priceMeta').textContent = lastFetchAt ? `上次抓取 ${fmtTime(lastFetchAt)}（台灣時間）· 只抓你輸入的代號` : '只抓你輸入的代號，價格存在這台裝置';

    $('holdings').innerHTML = rows.map(r => {
      const h = r.holding;
      if (!r.picked) return `<article class="holding"><div class="holding-head"><div><div class="symbol">${h.symbol}</div><div class="holding-meta">${h.shares} 股 · 平均成本 ${money(h.cost)}</div></div><div class="price"><strong>—</strong><div class="change flat">尚無價格</div></div></div><div class="session-line">還沒有這檔收盤價（可能尚未收盤或無成交），收盤後按「抓取價格」再試。</div><div class="card-actions"><button data-edit="${h.symbol}">編輯</button><button data-delete="${h.symbol}">刪除</button></div></article>`;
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
        <div class="session-line">${fallback}${SESSION_LABEL[p.session]}收盤價 · 價格時間 ${fmtTime(p.time)}（台灣時間）${p.tradeDate ? ` · 美股日期 ${p.tradeDate}` : ''} · 來源 ${p.source || '本機快取'}</div>
        <div class="card-actions"><button data-edit="${h.symbol}">編輯</button><button data-delete="${h.symbol}">刪除</button></div>
      </article>`;
    }).join('');

    document.querySelectorAll('[data-edit]').forEach(btn => btn.onclick = () => startEdit(btn.dataset.edit));
    document.querySelectorAll('[data-delete]').forEach(btn => btn.onclick = () => {
      if (!confirm(`刪除 ${btn.dataset.delete}？`)) return;
      holdings = holdings.filter(h => h.symbol !== btn.dataset.delete);
      saveHoldings(); render();
    });
  }

  function startEdit(symbol) {
    const h = holdings.find(x => x.symbol === symbol);
    if (!h) return;
    editingSymbol = symbol;
    $('editorTitle').textContent = `編輯 ${symbol}`;
    $('symbolInput').value = h.symbol; $('sharesInput').value = h.shares; $('costInput').value = h.cost;
    $('saveBtn').textContent = '儲存'; $('cancelEditBtn').hidden = false;
    $('symbolInput').focus();
  }
  function stopEdit() {
    editingSymbol = null; $('editorTitle').textContent = '新增持股'; $('saveBtn').textContent = '新增';
    $('cancelEditBtn').hidden = true; $('holdingForm').reset();
  }

  $('holdingForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const h = validateHolding({ symbol: $('symbolInput').value, shares: $('sharesInput').value, cost: $('costInput').value });
      holdings = holdings.filter(x => x.symbol !== editingSymbol && x.symbol !== h.symbol);
      holdings.push(h); holdings.sort((a, b) => a.symbol.localeCompare(b.symbol));
      saveHoldings(); stopEdit(); render();
      notice(`抓 ${h.symbol} 收盤價中…`);
      try {
        const parsed = await fetchInstant(h.symbol);
        notice(parsed.pendingSessions?.length ? `${h.symbol} 進行中的盤別尚未收盤，不採用最新成交，沿用上一盤收盤（沒有就等收盤後再抓）。` : '');
      } catch { notice(`${h.symbol} 抓價失敗，庫存已存好，稍後按抓取價格再試。`); }
      render();
    } catch (err) { notice(err.message); }
  });
  $('cancelEditBtn').onclick = stopEdit;
  $('sessionSelect').onchange = render;
  $('refreshBtn').onclick = () => refresh();

  const esc = t => t.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function renderViewpoints() {
    const merged = mergeViewpoints(syncedViewpoints, viewpoints);
    $('vpList').innerHTML = merged.map((v, i) => `
      <article class="vp-item">
        <div class="vp-head"><strong>${esc(v.date || '未標日期')}${i === 0 ? ' · 最新' : ''} · ${v.source}</strong>
        ${v.source === '本機' ? `<button type="button" data-vp-delete="${esc(v.id)}">刪除</button>` : ''}</div>
        <details ${i === 0 ? 'open' : ''}><summary>全文</summary><pre class="vp-text">${esc(v.text)}</pre></details>
      </article>`).join('');
    if (!merged.length && !$('vpKeyForm').hidden) $('vpSyncState').textContent = '輸入同步鑰匙後，作手觀點會自動同步到這裡；也可以用下面手動新增。';
    document.querySelectorAll('[data-vp-delete]').forEach(btn => btn.onclick = () => {
      if (!confirm('刪除這篇作手觀點？')) return;
      viewpoints = viewpoints.filter(v => v.id !== btn.dataset.vpDelete);
      saveViewpoints(); renderViewpoints(); notice('已刪除該篇作手觀點（只影響這台裝置）。');
    });
  }
  async function syncViewpoints() {
    const key = (localStorage.getItem(VP_SYNC_KEY) || '').trim();
    $('vpKeyForm').hidden = !!key;
    if (!key) { $('vpSyncState').textContent = '作手觀點尚未同步：輸入同步鑰匙後自動同步，鑰匙只存在這台裝置。'; renderViewpoints(); return; }
    try {
      // Ciphertext is fetched from the repo directly, so Pages deploy list needs no change.
      const r = await fetch(`https://raw.githubusercontent.com/ddrun27h/inventory-pl/main/viewpoints.enc.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(`同步檔讀不到（${r.status}）`);
      syncedViewpoints = await decryptViewpoints(await r.json(), key);
      $('vpSyncState').textContent = syncedViewpoints.length
        ? `已自動同步 ${syncedViewpoints.length} 篇，最新 ${syncedViewpoints[0].date}。內容加密傳輸、只在這台裝置解開。`
        : '已同步，目前沒有作手觀點。';
    } catch (e) {
      syncedViewpoints = [];
      $('vpKeyForm').hidden = false;
      $('vpSyncState').textContent = '同步失敗：鑰匙可能不正確，或同步檔還沒部署。確認鑰匙後重新儲存；手動新增的本機篇不受影響。';
    }
    renderViewpoints();
  }
  $('vpKeyForm').addEventListener('submit', e => {
    e.preventDefault();
    const key = $('vpKey').value.trim();
    if (!key) return;
    localStorage.setItem(VP_SYNC_KEY, key);
    $('vpKey').value = '';
    syncViewpoints();
    syncHoldings();
  });
  $('vpDate').value = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  $('vpForm').addEventListener('submit', e => {
    e.preventDefault();
    const text = $('vpText').value.trim();
    if (!text) return;
    viewpoints = parseViewpoints([...viewpoints, { id: `vp-${Date.now()}`, date: $('vpDate').value, text, createdAt: new Date().toISOString() }]);
    saveViewpoints(); renderViewpoints();
    $('vpText').value = '';
    notice('作手觀點已新增，只存在這台裝置。');
  });
  $('tokenForm').addEventListener('submit', e => {
    e.preventDefault();
    const token = $('ghToken').value.trim();
    if (!token) return;
    localStorage.setItem(GH_TOKEN_KEY, token);
    $('ghToken').value = '';
    notice('權杖已存，只存在這台裝置。');
    syncHoldings();
  });
  $('syncNowBtn').onclick = () => syncHoldings();
  $('removeTokenBtn').onclick = () => {
    localStorage.removeItem(GH_TOKEN_KEY);
    notice('權杖已移除，這台回到本機模式（鑰匙還在時仍可讀雲端）。');
    updateSyncUi();
  };
  $('useCloudBtn').onclick = () => {
    if (!pendingConflict) return;
    holdings = pendingConflict.cloud.holdings;
    holdingsMeta = { updatedAt: pendingConflict.cloud.updatedAt, baseUpdatedAt: pendingConflict.cloud.updatedAt, dirty: false };
    pendingConflict = null;
    saveHoldings(true); saveMeta(); render(); updateSyncUi();
    setSyncState('已採用雲端庫存，這台未上傳的修改已捨棄。');
    refresh();
  };
  $('useLocalBtn').onclick = async () => {
    if (!pendingConflict) return;
    holdingsMeta = { ...holdingsMeta, updatedAt: new Date().toISOString(), dirty: true };
    saveMeta();
    try { await uploadHoldings(true); } catch (e) { setSyncState(`上傳失敗：${e.message}`); }
  };
  $('exportBtn').onclick = () => {
    const blob = new Blob([JSON.stringify({ app: 'inventory-pl', version: 2, exportedAt: new Date().toISOString(), holdings, viewpoints }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'inventory-pl-backup.json'; a.click(); URL.revokeObjectURL(a.href);
  };
  $('importInput').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      holdings = parseHoldings(data);
      if (Array.isArray(data?.viewpoints)) { viewpoints = parseViewpoints(data); saveViewpoints(); renderViewpoints(); }
      saveHoldings(); stopEdit(); await refresh();
      notice('備份已匯入，庫存與作手觀點只存在這台裝置。');
    } catch (err) { notice(`匯入失敗：${err.message}`); }
    e.target.value = '';
  };

  // --- PWA: service worker + offline label (no install button on page) ---
  function updateOfflineBanner() { $('offlineBanner').hidden = navigator.onLine; }
  window.addEventListener('online', updateOfflineBanner);
  window.addEventListener('offline', updateOfflineBanner);
  if ('serviceWorker' in navigator) {
    // updateViaCache none + explicit update() so a new deploy is picked up
    // on the next open instead of serving a stale shell for up to a day.
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      reloading = true;
      window.location.reload();
    });
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
        .then(reg => {
          reg.update().catch(() => {});
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') reg.update().catch(() => {});
          });
        })
        .catch(() => {});
    });
  }
  updateOfflineBanner();

  loadLocal();
  render();
  renderViewpoints();
  updateSyncUi();
  syncViewpoints();
  syncHoldings();
  refresh();
}
