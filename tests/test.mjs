import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const app = require('../app.js');
const { parseYahoo, parseRobinhood, scheduledSession, scheduledPlan } = await import('../scripts/update-prices.mjs');

// Holding validation / import-export round trip shape
assert.deepEqual(app.validateHolding({ symbol: 'brk.b', shares: '2', cost: '400' }), { symbol: 'BRK-B', shares: 2, cost: 400 });
assert.throws(() => app.validateHolding({ symbol: 'AAPL', shares: 0, cost: 1 }));
assert.deepEqual(app.parseHoldings({ holdings: [{ symbol: 'AAPL', shares: 1, cost: 100 }] }), [{ symbol: 'AAPL', shares: 1, cost: 100 }]);

// Calculation example: 10 shares, cost 100, price 110, previous close 105
const quote = { previousClose: 105, previousCloseDate: '2026-12-17', sessions: { regular: { price: 110, time: '2026-12-18T21:00:00Z', tradeDate: '2026-12-18', source: 'test' } } };
const row = app.calcHolding({ symbol: 'TEST', shares: 10, cost: 100 }, quote, 'auto');
assert.equal(row.marketValue, 1100);
assert.equal(row.unrealized, 100);
assert.ok(Math.abs(row.unrealizedPct - 10) < 1e-9);
assert.equal(row.dayPnl, 50);
assert.equal(row.dayChangePct.toFixed(4), (110 / 105 * 100 - 100).toFixed(4));

// Missing requested session falls back and says so
const fb = app.pickSession(quote, 'overnight');
assert.equal(fb.session, 'regular');
assert.equal(fb.fallback, true);
assert.equal(fb.requested, 'overnight');

// Robinhood parsing: regular + after-hours classification, zero rejected
const rh = app.parseRobinhoodQuote('AAPL', {
  symbol: 'AAPL', last_trade_price: '338.030000', venue_last_trade_time: '2026-12-18T20:59:59Z',
  last_non_reg_trade_price: '338.625000', venue_last_non_reg_trade_time: '2026-12-19T00:59:16Z',
  previous_close: '328.730000', previous_close_date: '2026-12-17',
});
assert.equal(rh.sessions.regular.price, 338.03);
assert.equal(rh.sessions.after.price, 338.625);
assert.equal(app.parseRobinhoodQuote('AAPL', { symbol: 'AAPL', last_trade_price: '0', venue_last_trade_time: '2026-12-18T20:59:59Z' }), null);

// Script-side parsers agree
const rh2 = parseRobinhood('AAPL', { symbol: 'AAPL', last_trade_price: '10', venue_last_trade_time: '2026-12-18T21:00:00Z', last_non_reg_trade_price: '11', venue_last_non_reg_trade_time: '2026-12-19T06:00:00Z', previous_close: '9', previous_close_date: '2026-12-17' });
assert.equal(rh2.sessions.overnight.price, 11); // 01:00 ET = overnight

// Yahoo parsing with synthetic bars: pre / regular / after on one ET date
const t = iso => Math.floor(Date.parse(iso) / 1000);
const yahoo = { chart: { result: [{ meta: { symbol: 'TEST', previousClose: 90 }, timestamp: [t('2026-12-18T14:00:00Z'), t('2026-12-18T20:59:00Z'), t('2026-12-19T00:59:00Z')], indicators: { quote: [{ close: [95, 100, 101] }] } }] } };
const parsed = parseYahoo('TEST', yahoo);
assert.equal(parsed.sessions.pre.price, 95);
assert.equal(parsed.sessions.regular.price, 100);
assert.equal(parsed.sessions.after.price, 101);
assert.equal(parsed.previousClose, 90);

// Scheduled-session gate (ET): latest closed session at any time, so a
// GitHub cron delayed by hours still backfills the right close.
assert.equal(scheduledSession(new Date('2026-12-18T14:40:00Z')), 'pre');       // 09:40 EST
assert.equal(scheduledSession(new Date('2026-12-18T21:10:00Z')), 'regular');   // 16:10 EST
assert.equal(scheduledSession(new Date('2026-12-19T01:10:00Z')), 'after');     // 20:10 EST
assert.equal(scheduledSession(new Date('2026-12-18T09:10:00Z')), 'overnight'); // 04:10 EST
assert.equal(scheduledSession(new Date('2026-12-18T17:00:00Z')), 'pre');       // 12:00 EST, late pre run
assert.equal(scheduledSession(new Date('2026-12-19T06:00:00Z')), 'after');     // 01:00 EST, late after run
assert.equal(scheduledSession(new Date('2026-07-01T13:40:00Z')), 'pre');       // 09:40 EDT (DST)
assert.deepEqual(scheduledPlan(new Date('2026-12-18T23:00:00Z')).sessions, ['regular', 'pre']); // 18:00 EST heals both
assert.equal(scheduledPlan(new Date('2026-12-20T15:00:00Z')), null);           // Sunday: nothing owed

console.log('All tests passed.');
