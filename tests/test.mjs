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

// Robinhood parsing, close-only: after both sessions closed, both closes stored
const rhQuote = {
  symbol: 'AAPL', last_trade_price: '338.030000', venue_last_trade_time: '2026-12-18T20:59:59Z',
  last_non_reg_trade_price: '338.625000', venue_last_non_reg_trade_time: '2026-12-19T00:59:16Z',
  previous_close: '328.730000', previous_close_date: '2026-12-17',
};
const rh = app.parseRobinhoodQuote('AAPL', rhQuote, new Date('2026-12-19T01:30:00Z')); // Fri 20:30 ET
assert.equal(rh.sessions.regular.price, 338.03);
assert.equal(rh.sessions.after.price, 338.625);
assert.equal(rh.pendingSessions.length, 0);

// Pressing during regular hours: intraday latest trade NOT stored, pre close is
const intraday = app.parseRobinhoodQuote('AAPL', {
  symbol: 'AAPL', last_trade_price: '340.000000', venue_last_trade_time: '2026-12-18T16:59:00Z', // 11:59 ET
  last_non_reg_trade_price: '339.000000', venue_last_non_reg_trade_time: '2026-12-18T14:20:00Z', // 09:20 ET pre
  previous_close: '328.730000', previous_close_date: '2026-12-17',
}, new Date('2026-12-18T17:00:00Z')); // 12:00 ET, regular in progress
assert.equal(intraday.sessions.regular, undefined);
assert.equal(intraday.sessions.pre.price, 339);
assert.deepEqual(intraday.pendingSessions.map(p => p.session), ['regular']);
assert.equal('price' in intraday.pendingSessions[0], false); // pending price never kept
// P/L therefore uses the pre close, not the intraday print
assert.equal(app.calcHolding({ symbol: 'AAPL', shares: 1, cost: 300 }, app.mergeQuote(null, intraday), 'auto').price, 339);

// Pressing during after-hours: after latest trade pending, regular close stored
const afterOpen = app.parseRobinhoodQuote('AAPL', rhQuote, new Date('2026-12-18T23:00:00Z')); // 18:00 ET
assert.equal(afterOpen.sessions.regular.price, 338.03);
assert.equal(afterOpen.sessions.after, undefined); // its last trade is still in the future here
const afterLive = app.parseRobinhoodQuote('AAPL', {
  ...rhQuote, last_non_reg_trade_price: '339.500000', venue_last_non_reg_trade_time: '2026-12-18T22:59:00Z',
}, new Date('2026-12-18T23:00:00Z'));
assert.equal(afterLive.sessions.after, undefined);
assert.deepEqual(afterLive.pendingSessions.map(p => p.session), ['after']);

// Overnight in progress (evening): rejected until 04:00 ET next morning
const overnightQuote = {
  symbol: 'AAPL', last_trade_price: '338.030000', venue_last_trade_time: '2026-12-18T20:59:59Z',
  last_non_reg_trade_price: '337.000000', venue_last_non_reg_trade_time: '2026-12-19T02:30:00Z', // Fri 21:30 ET
  previous_close: '328.730000', previous_close_date: '2026-12-17',
};
const onLive = app.parseRobinhoodQuote('AAPL', overnightQuote, new Date('2026-12-19T03:00:00Z')); // 22:00 ET
assert.equal(onLive.sessions.overnight, undefined);
assert.deepEqual(onLive.pendingSessions.map(p => p.session), ['overnight']);
const onClosed = app.parseRobinhoodQuote('AAPL', overnightQuote, new Date('2026-12-19T09:30:00Z')); // Sat 04:30 ET
assert.equal(onClosed.sessions.overnight.price, 337);

// $0 rejected (regular-only $0 quote is unusable; $0 non-reg does not poison regular)
assert.equal(app.parseRobinhoodQuote('AAPL', { symbol: 'AAPL', last_trade_price: '0', venue_last_trade_time: '2026-12-18T20:59:59Z' }, new Date('2026-12-19T01:30:00Z')), null);
const zeroNonReg = app.parseRobinhoodQuote('AAPL', { ...rhQuote, last_non_reg_trade_price: '0' }, new Date('2026-12-19T01:30:00Z'));
assert.equal(zeroNonReg.sessions.after, undefined);
assert.equal(zeroNonReg.sessions.regular.price, 338.03);

// No-trade placeholder: non-reg echoes previous close dated on/before previous-close date
const placeholder = app.parseRobinhoodQuote('AAPL', {
  symbol: 'AAPL', last_trade_price: '338.030000', venue_last_trade_time: '2026-12-18T20:59:59Z',
  last_non_reg_trade_price: '328.730000', venue_last_non_reg_trade_time: '2026-12-18T01:00:00Z', // Dec 17 20:00 ET
  previous_close: '328.730000', previous_close_date: '2026-12-17',
}, new Date('2026-12-19T01:30:00Z'));
assert.equal(placeholder.sessions.after, undefined);
assert.equal(placeholder.sessions.regular.price, 338.03); // falls back to regular close

console.log('All tests passed.');

// PWA: manifest/icons/sw retained for browser-menu install; no install button or feature-description block on page (2026-12-21)
import { readFileSync, existsSync } from 'node:fs';
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.webmanifest', root), 'utf8'));
assert.equal(manifest.name, '庫存損益');
assert.equal(manifest.short_name, '庫存損益');
assert.equal(manifest.start_url, '.'); // relative: works under /inventory-pl/
assert.equal(manifest.scope, '.');
assert.equal(manifest.display, 'standalone');
assert.ok(manifest.theme_color && manifest.background_color);
const iconSizes = manifest.icons.map(i => `${i.sizes}:${i.purpose}`);
assert.ok(iconSizes.includes('192x192:any'));
assert.ok(iconSizes.includes('512x512:any'));
assert.ok(iconSizes.includes('512x512:maskable'));
for (const icon of manifest.icons) {
  const path = new URL(icon.src, root);
  assert.ok(existsSync(path), `missing icon ${icon.src}`);
  assert.ok(readFileSync(path, 'utf8').includes('viewBox="0 0 512 512"'), `${icon.src} svg`);
}
const indexHtml = readFileSync(new URL('index.html', root), 'utf8');
assert.ok(indexHtml.includes('rel="manifest" href="manifest.webmanifest"'));
assert.ok(indexHtml.includes('name="theme-color"'));
assert.ok(!indexHtml.includes('installBtn') && !indexHtml.includes('installCard')); // no install button on page
assert.ok(!indexHtml.includes('<footer')); // no feature-description block
for (const v of ['auto','overnight','pre','regular','after']) assert.ok(indexHtml.includes(`value="${v}"`), `session option ${v}`);
const sw = readFileSync(new URL('sw.js', root), 'utf8');
assert.ok(sw.includes("url.origin !== self.location.origin")); // price requests bypass cache
assert.ok(!sw.includes('allorigins') && !sw.includes('robinhood'));
const appJs = readFileSync(new URL('app.js', root), 'utf8');
assert.ok(!appJs.includes('beforeinstallprompt'));
assert.ok(appJs.includes("serviceWorker.register('sw.js', { updateViaCache: 'none' })"));
assert.ok(appJs.includes('SESSION_KEY')); // session choice persisted
console.log('PWA checks passed.');

// Viewpoints: local-only, newest first
const { parseViewpoints } = app;
const vps = parseViewpoints({ viewpoints: [
  { id: 'a', date: '2026-12-20', text: '舊', createdAt: '2026-12-20T00:00:00Z' },
  { id: 'b', date: '2026-12-21', text: '新', createdAt: '2026-12-21T00:00:00Z' },
  { id: 'c', date: '2026-12-21', text: '  ', createdAt: '' },
]});
assert.equal(vps.length, 2);
assert.equal(vps[0].id, 'b'); // newest on top
assert.ok(indexHtml.includes('作手觀點') && !indexHtml.includes('id="vpForm"'));
assert.ok(appJs.includes('sync.enc.json'));
console.log('Viewpoint checks passed.');

// Encrypted sync: AES-GCM/PBKDF2 round trip, wrong key rejected, merge dedupes
import { randomBytes, pbkdf2Sync, createCipheriv } from 'node:crypto';
const testKey = 'test-key-0123456789-abcdefghijklmnopqrstuv';
const salt = randomBytes(16), iv = randomBytes(12);
const derived = pbkdf2Sync(testKey, salt, 310000, 32, 'sha256');
const cipher = createCipheriv('aes-256-gcm', derived, iv);
const plain = JSON.stringify({ viewpoints: [{ id: 'sync-9', date: '2026-12-21', text: '同步篇', createdAt: '2026-12-21T00:00:00Z' }] });
const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
const enc = { v: 1, iterations: 310000, salt: salt.toString('base64'), iv: iv.toString('base64'), data: ct.toString('base64') };
const decrypted = await app.decryptViewpoints(enc, testKey);
assert.equal(decrypted[0].text, '同步篇');
await assert.rejects(() => app.decryptViewpoints(enc, 'wrong-key-0123456789-abcdefghijklmnopqrst'));
const merged = app.mergeViewpoints(decrypted, [
  { id: 'local-dup', date: '2026-12-21', text: '同步篇', createdAt: '2026-12-21T01:00:00Z' },
  { id: 'local-1', date: '2026-12-20', text: '本機篇', createdAt: '2026-12-20T00:00:00Z' },
]);
assert.equal(merged.length, 2); // duplicate manual copy dropped
assert.equal(merged[0].source, '同步');
assert.equal(merged[1].source, '本機');
assert.ok(!indexHtml.includes('vpKeyForm') && !indexHtml.includes('同步鑰匙')); // no key field: personal link only
assert.ok(indexHtml.includes('id="tabViewpoints"') && indexHtml.includes('作手觀點'));
console.log('Encrypted viewpoint sync checks passed.');

// Holdings encrypted sync: round trip, wrong key, conflict decisions
const holdingsPayload = { holdings: [{ symbol: 'AAPL', shares: 3, cost: 200 }], updatedAt: '2026-12-21T02:00:00Z', deviceId: 'dev-test' };
const encHoldings = await app.encryptJson(holdingsPayload, testKey);
assert.ok(!JSON.stringify(encHoldings).includes('AAPL')); // ciphertext only
const decHoldings = app.parseHoldingsPayload(await app.decryptJson(encHoldings, testKey));
assert.deepEqual(decHoldings.holdings, holdingsPayload.holdings);
assert.equal(decHoldings.updatedAt, holdingsPayload.updatedAt);
await assert.rejects(() => app.decryptJson(encHoldings, 'wrong-key-0123456789-abcdefghijklmnopqrst'));
const cloudNewer = { holdings: [], updatedAt: '2026-12-21T03:00:00Z', deviceId: 'dev-other' };
assert.equal(app.decideHoldingsSync({ dirty: false, baseUpdatedAt: '2026-12-21T02:00:00Z' }, cloudNewer), 'apply-cloud');
assert.equal(app.decideHoldingsSync({ dirty: true, baseUpdatedAt: '2026-12-21T02:00:00Z' }, cloudNewer), 'conflict'); // never silent overwrite
assert.equal(app.decideHoldingsSync({ dirty: true, baseUpdatedAt: cloudNewer.updatedAt }, cloudNewer), 'upload');
assert.equal(app.decideHoldingsSync({ dirty: false, baseUpdatedAt: cloudNewer.updatedAt }, cloudNewer), 'uptodate');
assert.equal(app.decideHoldingsSync({ dirty: true, baseUpdatedAt: '' }, null), 'upload');
assert.equal(app.decideHoldingsSync({ dirty: false, baseUpdatedAt: '' }, null), 'none');
assert.ok(!indexHtml.includes('tokenForm') && !indexHtml.includes('ghToken')); // no token needed: Muse syncs everything
assert.ok(!indexHtml.includes('holdingForm')); // read-only mirror, edit in space
console.log('Holdings encrypted sync checks passed.');

// Full sync payload: holdings + quotes + viewpoints in one encrypted file
const syncPayload = { syncedAt: '2026-12-21T02:20:00Z', holdings: [{ symbol: 'TEST', shares: 2, cost: 50 }],
  quotes: { TEST: { previousClose: 55, sessions: { regular: { price: 60, time: '2026-12-18T21:00:00Z', tradeDate: '2026-12-18', source: '空間同步收盤價' } } } },
  viewpoints: [{ id: 'sync-1', date: '2026-12-18', text: '觀點', createdAt: '2026-12-18T00:00:00Z', charts: [{ ticker: 'TEST', avgCost: 50, support: 55, resistance: 65, series: [{ date: '2026-12-17', close: 58, volume: 100 }, { date: '2026-12-18', close: 60, volume: 200 }] }] }] };
const encSync = await app.encryptJson(syncPayload, testKey);
assert.ok(!JSON.stringify(encSync).includes('TEST'));
const decSync = app.parseSyncPayload(await app.decryptJson(encSync, testKey));
assert.equal(decSync.holdings[0].symbol, 'TEST');
assert.equal(decSync.viewpoints[0].text, '觀點');
assert.equal(decSync.viewpoints[0].charts[0].series.length, 2);
assert.equal(decSync.viewpoints[0].charts[0].support, 55);
assert.equal(app.calcHolding(decSync.holdings[0], decSync.quotes.TEST, 'overnight').picked.fallback, true);
console.log('Full sync checks passed.');

assert.ok(appJs.includes('#k=') || appJs.includes('[#&]k='));
assert.ok(appJs.includes('history.replaceState'));
console.log('Key-link checks passed.');

assert.equal(app.parseSyncCode('?c=Ab3dEf78',''), 'Ab3dEf78');
assert.equal(app.parseSyncCode('','#k=longkey'), 'longkey');
assert.equal(app.parseSyncCode('?c=short',''), '');
