#!/usr/bin/env node
// Scheduled price snapshot builder.
// Privacy: reads only the public symbols.json watchlist. It never reads holdings.
// Sources: Yahoo Finance chart bars (pre/regular/after) and Robinhood public
// quote fields (overnight/non-regular). Both are unofficial free endpoints;
// failures keep the previous snapshot instead of inventing prices.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_ORDER = ['overnight', 'pre', 'regular', 'after'];
const UA = 'Mozilla/5.0 (compatible; inventory-pl price snapshot)';

export function etParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
  }).formatToParts(date);
  const o = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return { date: `${o.year}-${o.month}-${o.day}`, hour: +o.hour % 24, minute: +o.minute, weekday: o.weekday };
}
export function sessionForEtTime(hour, minute) {
  const m = hour * 60 + minute;
  if (m >= 4 * 60 && m < 9 * 60 + 30) return 'pre';
  if (m >= 9 * 60 + 30 && m < 16 * 60) return 'regular';
  if (m >= 16 * 60 && m <= 20 * 60) return 'after'; // 20:00 print is the after-hours close
  return 'overnight';
}
// Which just-closed session a scheduled run should capture, by ET clock.
// Windows are wide so GitHub cron delays still capture the right session;
// data timestamps are validated again before anything is stored.
export function scheduledSession(date = new Date()) {
  const { hour, minute } = etParts(date);
  const m = hour * 60 + minute;
  if (m >= 4 * 60 + 2 && m < 7 * 60) return 'overnight';
  if (m >= 9 * 60 + 35 && m < 12 * 60) return 'pre';
  if (m >= 16 * 60 + 5 && m < 19 * 60) return 'regular';
  if (m >= 20 * 60 + 5) return 'after';
  return null;
}
const validPrice = v => Number.isFinite(v) && v > 0;

async function fetchJson(url, timeoutMs = 15000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
async function pool(items, size, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const idx = i++; try { out[idx] = await fn(items[idx]); } catch (e) { out[idx] = { error: String(e.message || e) }; } }
  }));
  return out;
}

export function parseYahoo(symbol, json) {
  const res = json?.chart?.result?.[0];
  if (!res || res.meta?.symbol?.toUpperCase() !== symbol.toUpperCase()) return null;
  const ts = res.timestamp || [];
  const closes = res.indicators?.quote?.[0]?.close || [];
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const c = closes[i];
    if (!validPrice(c)) continue;
    const d = new Date(ts[i] * 1000);
    const et = etParts(d);
    bars.push({ time: d.toISOString(), etDate: et.date, session: sessionForEtTime(et.hour, et.minute), price: +c });
  }
  if (!bars.length) return null;
  // Latest ET date that has a regular session is the trade date.
  const regularDates = [...new Set(bars.filter(b => b.session === 'regular').map(b => b.etDate))].sort();
  const tradeDate = regularDates.at(-1) || bars.at(-1).etDate;
  const sessions = {};
  for (const s of ['pre', 'regular', 'after']) {
    const day = bars.filter(b => b.etDate === tradeDate && b.session === s);
    if (day.length) { const last = day.at(-1); sessions[s] = { price: last.price, time: last.time, tradeDate, source: 'Yahoo Finance' }; }
  }
  // Overnight bars, if Yahoo ever provides them: 20:00 ET previous evening
  // through 04:00 ET on tradeDate.
  const on = bars.filter(b => b.session === 'overnight' && b.etDate <= tradeDate);
  if (on.length) { const last = on.at(-1); sessions.overnight = { price: last.price, time: last.time, tradeDate, source: 'Yahoo Finance' }; }
  let previousClose = null, previousCloseDate = null;
  const prevDate = regularDates.filter(d => d < tradeDate).at(-1);
  if (prevDate) {
    const prev = bars.filter(b => b.etDate === prevDate && b.session === 'regular').at(-1);
    if (prev) { previousClose = prev.price; previousCloseDate = prevDate; }
  }
  if (!validPrice(previousClose) && validPrice(res.meta.previousClose)) previousClose = +res.meta.previousClose;
  return { tradeDate, previousClose, previousCloseDate, sessions };
}

export function parseRobinhood(symbol, q) {
  if (!q || q.symbol?.toUpperCase() !== symbol.toUpperCase()) return null;
  const sessions = {};
  const reg = parseFloat(q.last_trade_price);
  if (validPrice(reg) && q.venue_last_trade_time) {
    const et = etParts(new Date(q.venue_last_trade_time));
    sessions.regular = { price: reg, time: new Date(q.venue_last_trade_time).toISOString(), tradeDate: et.date, source: 'Robinhood' };
  }
  const nonReg = parseFloat(q.last_non_reg_trade_price ?? q.last_extended_hours_trade_price);
  if (validPrice(nonReg) && q.venue_last_non_reg_trade_time) {
    const d = new Date(q.venue_last_non_reg_trade_time);
    const et = etParts(d);
    const s = sessionForEtTime(et.hour, et.minute);
    if (s !== 'regular') sessions[s] = { price: nonReg, time: d.toISOString(), tradeDate: et.date, source: 'Robinhood' };
  }
  const previousClose = parseFloat(q.previous_close);
  return {
    tradeDate: sessions.regular?.tradeDate || null,
    previousClose: validPrice(previousClose) ? previousClose : null,
    previousCloseDate: q.previous_close_date || null,
    sessions,
  };
}

async function fetchYahoo(symbol) {
  const sym = encodeURIComponent(symbol);
  let lastErr;
  for (const host of ['query1', 'query2']) {
    try {
      const j = await fetchJson(`https://${host}.finance.yahoo.com/v8/finance/chart/${sym}?range=5d&interval=2m&includePrePost=true`);
      const parsed = parseYahoo(symbol, j);
      if (parsed) return parsed;
      lastErr = new Error('unparseable');
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
async function fetchRobinhood(symbol) {
  const rhSymbol = symbol.replace(/-/g, '.'); // e.g. BRK-B -> BRK.B
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const j = await fetchJson(`https://api.robinhood.com/quotes/${encodeURIComponent(rhSymbol)}/`, 20000);
      const parsed = parseRobinhood(rhSymbol, j);
      if (!parsed) throw new Error('unparseable');
      return parsed;
    } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 800)); }
  }
  throw lastErr;
}

function mergeQuote(existing, incoming, onlySession) {
  const out = existing ? structuredClone(existing) : { sessions: {} };
  out.sessions ||= {};
  for (const s of SESSION_ORDER) {
    if (onlySession && s !== onlySession) continue;
    const inc = incoming.sessions?.[s];
    if (!inc || !validPrice(inc.price) || !inc.time) continue;
    const cur = out.sessions[s];
    if (!cur || inc.time >= cur.time) out.sessions[s] = inc;
  }
  if (validPrice(incoming.previousClose)) {
    // Keep the previous close that belongs to the newest trade date we know.
    if (!out.previousCloseDate || (incoming.previousCloseDate && incoming.previousCloseDate >= out.previousCloseDate)) {
      out.previousClose = incoming.previousClose;
      out.previousCloseDate = incoming.previousCloseDate || out.previousCloseDate || null;
    }
  }
  if (incoming.tradeDate && (!out.tradeDate || incoming.tradeDate >= out.tradeDate)) out.tradeDate = incoming.tradeDate;
  return out;
}

async function main() {
  const arg = (process.argv[2] || process.env.SESSION || 'auto').toLowerCase();
  const target = arg === 'auto' ? scheduledSession() : arg;
  if (!target) { console.log('Outside a session-close capture window (ET); nothing to do.'); return; }
  if (!['all', ...SESSION_ORDER].includes(target)) throw new Error(`Unknown session: ${target}`);
  const onlySession = target === 'all' ? null : target;
  console.log(`Capturing session: ${target} (ET now ${JSON.stringify(etParts())})`);

  const { symbols } = JSON.parse(await readFile(path.join(root, 'symbols.json'), 'utf8'));
  let existing = { symbols: {} };
  try { existing = JSON.parse(await readFile(path.join(root, 'prices.json'), 'utf8')); } catch {}
  const next = { generatedAt: existing.generatedAt || null, source: 'Yahoo Finance (pre/regular/after) + Robinhood (overnight/non-regular); unofficial free endpoints', symbols: structuredClone(existing.symbols || {}) };

  // Yahoo covers pre/regular/after; Robinhood covers overnight. For "all"
  // (manual seed) run both. Overnight-only runs skip Yahoo.
  let ok = 0, failed = 0;
  if (target !== 'overnight') {
    const results = await pool(symbols, 12, fetchYahoo);
    results.forEach((r, i) => {
      if (r && !r.error) { next.symbols[symbols[i]] = mergeQuote(next.symbols[symbols[i]], r, onlySession); ok++; }
      else { failed++; console.warn(`Yahoo ${symbols[i]}: ${r?.error || 'no data'}`); }
    });
  }
  if (target === 'overnight' || target === 'all') {
    const results = await pool(symbols, 4, fetchRobinhood);
    results.forEach((r, i) => {
      if (r && !r.error) { next.symbols[symbols[i]] = mergeQuote(next.symbols[symbols[i]], r, onlySession); ok++; }
      else { failed++; console.warn(`Robinhood ${symbols[i]}: ${r?.error || 'no data'}`); }
    });
  }
  console.log(`Fetched ok=${ok} failed=${failed} symbols=${symbols.length}`);
  if (ok === 0) { console.log('No successful fetches; keeping previous prices.json unchanged.'); return; }

  const before = JSON.stringify(existing.symbols || {});
  const after = JSON.stringify(next.symbols);
  if (before === after) { console.log('Prices unchanged; not rewriting prices.json (no meaningless commit).'); return; }
  next.generatedAt = new Date().toISOString();
  await writeFile(path.join(root, 'prices.json'), JSON.stringify(next, null, 1) + '\n');
  console.log('prices.json updated.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exit(1); });
}
