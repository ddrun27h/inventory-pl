'use strict';
const HOLDINGS_KEY = 'inventory-pl.holdings.v1';
const QUOTE_CACHE_KEY = 'inventory-pl.quoteCache.v1';
const SESSION_KEY = 'inventory-pl.session.v1';
const LAST_FETCH_KEY = 'inventory-pl.lastFetchAt.v1';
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
function parseRobinhoodQuote(symbol, q) {
  if (!q || normalizeSymbol(q.symbol) !== normalizeSymbol(symbol)) return null;
  const sessions = {};
  const reg = parseFloat(q.last_trade_price);
  if (validPrice(reg) && q.venue_last_trade_time) {
    const d = new Date(q.venue_last_trade_time);
    if (!Number.isNaN(d)) sessions.regular = { price: reg, time: d.toISOString(), tradeDate: etParts(d).date, source: 'Robinhood 即時補抓' };
  }
  const nonReg = parseFloat(q.last_non_reg_trade_price ?? q.last_extended_hours_trade_price);
  if (validPrice(nonReg) && q.venue_last_non_reg_trade_time) {
    const d = new Date(q.venue_last_non_reg_trade_time);
    if (!Number.isNaN(d)) {
      const et = etParts(d); const s = sessionForEtTime(et.hour, et.minute);
      if (s !== 'regular') sessions[s] = { price: nonReg, time: d.toISOString(), tradeDate: et.date, source: 'Robinhood 即時補抓' };
    }
  }
  if (!Object.keys(sessions).length) return null;
  const prev = parseFloat(q.previous_close);
  return { tradeDate: sessions.regular?.tradeDate || null, previousClose: validPrice(prev) ? prev : null, previousCloseDate: q.previous_close_date || null, sessions, fetchedAt: new Date().toISOString() };
}
function mergeQuote(base, extra) {
  if (!base) return extra || null;
  if (!extra) return base;
  const out = { ...base, sessions: { ...(base.sessions || {}) } };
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
  module.exports = { normalizeSymbol, validateHolding, parseHoldings, parseRobinhoodQuote, mergeQuote, pickSession, calcHolding, sessionForEtTime };
}

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  let holdings = [];
  let quoteCache = {};
  let editingSymbol = null;

  const money = v => v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const signedMoney = v => v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${money(v)}`;
  const pct = v => v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
  const cls = v => v == null || v === 0 ? 'flat' : v > 0 ? 'up' : 'down';
  const fmtTime = iso => iso ? new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '—';
  const notice = msg => { $('notice').textContent = msg || ''; };

  function loadLocal() {
    try { holdings = parseHoldings(JSON.parse(localStorage.getItem(HOLDINGS_KEY) || '[]')); } catch { holdings = []; }
    try { quoteCache = JSON.parse(localStorage.getItem(QUOTE_CACHE_KEY) || '{}') || {}; } catch { quoteCache = {}; }
    $('sessionSelect').value = localStorage.getItem(SESSION_KEY) || 'auto';
  }
  function saveHoldings() { localStorage.setItem(HOLDINGS_KEY, JSON.stringify(holdings)); }
  function saveCache() { try { localStorage.setItem(QUOTE_CACHE_KEY, JSON.stringify(quoteCache)); } catch {} }
  function quoteFor(symbol) { return quoteCache[symbol] || null; }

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
    fetching = true;
    const btn = $('refreshBtn');
    btn.disabled = true; btn.textContent = '抓取中…'; btn.setAttribute('aria-busy', 'true');
    notice(`抓取價格中…只抓你輸入的 ${holdings.length} 檔。`);
    const failures = [];
    try {
      await Promise.all(holdings.map(async h => { try { await fetchInstant(h.symbol); } catch { failures.push(h.symbol); } }));
      const fetchedAt = new Date().toISOString();
      try { localStorage.setItem(LAST_FETCH_KEY, fetchedAt); } catch {}
      render();
      const okCount = holdings.length - failures.length;
      if (failures.length) notice(`已更新 ${okCount} 檔；${failures.join('、')} 抓取失敗，沿用這台裝置上次的舊價（沒有舊價的顯示尚無價格）。抓取時間 ${fmtTime(fetchedAt)}。`);
      else notice(`價格已更新，共 ${okCount} 檔。抓取時間 ${fmtTime(fetchedAt)}（台灣時間）。`);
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
      if (!r.picked) return `<article class="holding"><div class="holding-head"><div><div class="symbol">${h.symbol}</div><div class="holding-meta">${h.shares} 股 · 平均成本 ${money(h.cost)}</div></div><div class="price"><strong>—</strong><div class="change flat">尚無價格</div></div></div><div class="session-line">還沒有這檔價格，按「抓取價格」再試。</div><div class="card-actions"><button data-edit="${h.symbol}">編輯</button><button data-delete="${h.symbol}">刪除</button></div></article>`;
      const p = r.picked;
      const fallback = p.fallback ? `<span class="fallback">${SESSION_LABEL[p.requested]}無資料，沿用${SESSION_LABEL[p.session]}</span> · ` : '';
      return `<article class="holding">
        <div class="holding-head"><div><div class="symbol">${h.symbol}</div><div class="holding-meta">${h.shares} 股 · 平均成本 ${money(h.cost)}</div></div>
        <div class="price"><strong>${money(r.price)}</strong><div class="change ${cls(r.dayChange)}">${r.dayChange == null ? '—' : `${r.dayChange > 0 ? '+' : ''}${r.dayChange.toFixed(2)} (${pct(r.dayChangePct)})`}</div></div></div>
        <div class="grid">
          <div><span>市值</span><b>${money(r.marketValue)}</b></div>
          <div><span>未實現損益</span><b class="${cls(r.unrealized)}">${signedMoney(r.unrealized)} (${pct(r.unrealizedPct)})</b></div>
          <div><span>今日損益</span><b class="${cls(r.dayPnl)}">${signedMoney(r.dayPnl)}</b></div>
          <div><span>前一正常盤收盤</span><b>${money(r.previousClose)}</b></div>
        </div>
        <div class="session-line">${fallback}${SESSION_LABEL[p.session]}${p.session === sessionForEtTime(etParts(new Date()).hour, etParts(new Date()).minute) && p.tradeDate === etParts(new Date()).date ? '最新成交（尚未收盤）' : '收盤快照'} · 價格時間 ${fmtTime(p.time)}（台灣時間）${p.tradeDate ? ` · 美股日期 ${p.tradeDate}` : ''} · 來源 ${p.source || '本機快取'}</div>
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
      notice(`抓 ${h.symbol} 價格中…`); try { await fetchInstant(h.symbol); notice(''); } catch { notice(`${h.symbol} 抓價失敗，庫存已存好，稍後按抓取價格再試。`); } render();
    } catch (err) { notice(err.message); }
  });
  $('cancelEditBtn').onclick = stopEdit;
  $('sessionSelect').onchange = render;
  $('refreshBtn').onclick = () => refresh();
  $('exportBtn').onclick = () => {
    const blob = new Blob([JSON.stringify({ app: 'inventory-pl', version: 1, exportedAt: new Date().toISOString(), holdings }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'inventory-pl-backup.json'; a.click(); URL.revokeObjectURL(a.href);
  };
  $('importInput').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      holdings = parseHoldings(JSON.parse(await file.text()));
      saveHoldings(); stopEdit(); await refresh();
      notice('備份已匯入，庫存只存在這台裝置。');
    } catch (err) { notice(`匯入失敗：${err.message}`); }
    e.target.value = '';
  };

  loadLocal();
  render();
  refresh();
}
