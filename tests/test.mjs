import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const app = require('../app.js');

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

console.log('All tests passed.');
