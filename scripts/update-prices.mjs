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
// GitHub cron can be delayed by hours or dropped, so this returns the most
// recent closed session at ANY time (not a narrow window): a late run still
// backfills the right close from Yahoo's 5-day bars. Only overnight depends
// on Robinhood's latest non-regular print, so it is captured in the
// 04:02-09:29 ET window before pre-market prints overwrite it.
export function scheduledSession(date = new Date()) {
  const { hour, minute } = etParts(date);
  const m = hour * 60 + minute;
  if (m >= 4 * 60 + 2 && m < 9 * 60 + 30) return 'overnight';
  if (m >= 9 * 60 + 32 && m < 16 * 60) return 'pre';
  if (m >= 16 * 60 + 2 && m < 20 * 60) return 'regular';
  if (m >= 20 * 60 + 2) return 'after';
  if (m < 4 * 60) return 'after'; // after-midnight late run: yesterday's after close
  return null; // 09:30-09:31 / 16:00-16:01 / 20:00-20:01 / 04:00-04:01 settle minutes
}
// Sessions a scheduled run should (re)capture: the latest closed one plus
// earlier same-day closes Yahoo can still backfill, so one late run heals
// several missed crons at once.
export function scheduledPlan(date = new Date()) {
  const latest = scheduledSession(date);
  if (!latest) return null;
  const { date: etDate, weekday, hour } = etParts(date);
  // Weekend: only Saturday morning still owes Friday night's overnight close.
  if (weekday === 'Sun' || (weekday === 'Sat' && hour >= 10)) return null;
  const sessions = {
    overnight: ['overnight', 'after', 'regular', 'pre'],
    pre: ['pre', 'regular', 'after'],
    regular: ['regular', 'pre'],
    after: ['after', 'regular', 'pre'],
  }[latest];
  return { latest, sessions, key: `${etDate}:${latest}` };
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

function mergeQuote(existing, incoming, onlySessions) {
  const out = existing ? structuredClone(existing) : { sessions: {} };
  out.sessions ||= {};
  for (const s of SESSION_ORDER) {
    if (onlySessions && !onlySessions.includes(s)) continue;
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
  const plan = arg === 'auto' ? scheduledPlan() : null;
  if (arg === 'auto' && !plan) { console.log('Session-close settle minute (ET); nothing to do.'); return; }
  if (arg !== 'auto' && !['all', ...SESSION_ORDER].includes(arg)) throw new Error(`Unknown session: ${arg}`);
  const onlySessions = plan ? plan.sessions : (arg === 'all' ? null : [arg]);
  console.log(`Capturing sessions: ${onlySessions ? onlySessions.join(',') : 'all'} (ET now ${JSON.stringify(etParts())})`);

  const { symbols } = JSON.parse(await readFile(path.join(root, 'symbols.json'), 'utf8'));
  let existing = { symbols: {} };
  try { existing = JSON.parse(await readFile(path.join(root, 'prices.json'), 'utf8')); } catch {}
  // Frequent cron + late/dropped runs: once this close is captured, later
  // runs exit before fetching, so retries are cheap and never re-commit.
  if (plan && existing.captureKey === plan.key) { console.log(`Close ${plan.key} already captured; nothing to do.`); return; }
  const next = { generatedAt: existing.generatedAt || null, captureKey: existing.captureKey || null, source: 'Yahoo Finance (pre/regular/after) + Robinhood (overnight/non-regular); unofficial free endpoints', symbols: structuredClone(existing.symbols || {}) };

  // Yahoo covers pre/regular/after (5-day bars backfill late runs);
  // Robinhood covers overnight. Manual "all" runs both.
  const wantYahoo = !onlySessions || onlySessions.some(s => s !== 'overnight');
  const wantRobinhood = !onlySessions || onlySessions.includes('overnight');
  let ok = 0, failed = 0;
  if (wantYahoo) {
    const results = await pool(symbols, 12, fetchYahoo);
    results.forEach((r, i) => {
      if (r && !r.error) { next.symbols[symbols[i]] = mergeQuote(next.symbols[symbols[i]], r, onlySessions); ok++; }
      else { failed++; console.warn(`Yahoo ${symbols[i]}: ${r?.error || 'no data'}`); }
    });
  }
  if (wantRobinhood) {
    const results = await pool(symbols, 4, fetchRobinhood);
    results.forEach((r, i) => {
      if (r && !r.error) { next.symbols[symbols[i]] = mergeQuote(next.symbols[symbols[i]], r, onlySessions); ok++; }
      else { failed++; console.warn(`Robinhood ${symbols[i]}: ${r?.error || 'no data'}`); }
    });
  }
  console.log(`Fetched ok=${ok} failed=${failed} symbols=${symbols.length}`);
  if (ok === 0) { console.log('No successful fetches; keeping previous prices.json unchanged.'); return; }
  // Mark this close captured only on a broadly successful fetch, so a
  // rate-limited run is retried by the next frequent cron.
  if (plan && ok >= symbols.length * 0.5) next.captureKey = plan.key;

  const before = JSON.stringify({ s: existing.symbols || {}, k: existing.captureKey || null });
  const after = JSON.stringify({ s: next.symbols, k: next.captureKey });
  if (before === after) { console.log('Prices unchanged; not rewriting prices.json (no meaningless commit).'); return; }
  next.generatedAt = new Date().toISOString();
  await writeFile(path.join(root, 'prices.json'), JSON.stringify(next, null, 1) + '\n');
  console.log('prices.json updated.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exit(1); });
}
