// QC/bug-hunter repro — assert perilaku BENAR. Merah = bug terbukti ada.
// Jalankan terpisah dari suite builder: node --test test/qc.test.mjs
// Mock/temp saja: nol jaringan, nol helper asli, nol order, nol key.
// Builder-fix wajib membuat suite ini hijau sebelum order pertama (lihat QC.md).

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildBindOrder, computeBindNonce } from '../src/bind.mjs';
import { Bot, simulateRace } from '../src/bot.mjs';
import { PredictedClient, assertPayloadShape, buildOrderPayload } from '../src/client.mjs';
import { loadConfig, RACE } from '../src/config.mjs';
import { parseKrakenTicker } from '../src/feed.mjs';
import { acquireLock } from '../src/lock.mjs';
import { defaultState, loadState } from '../src/state.mjs';
import { planOrders } from '../src/strategy.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'predicted-qc-'));
const C8 = 'abcd1234';
const cfgIn = (dir, extra = {}) => loadConfig({
  PREDICTED_STATE_FILE: join(dir, 'state.json'),
  PREDICTED_KILL_FILE: join(dir, 'KILL'),
  PREDICTED_LOCK_FILE: join(dir, 'bot.lock'),
  PREDICTED_RETRY_BASE_MS: '1',
  ...extra,
});
const dryCfg = (extra = {}) => cfgIn(tmp(), extra);
const liveCfg = (extra = {}) => cfgIn(tmp(), { PREDICTED_LIVE: '1', PREDICTED_COMMIT8: C8, ...extra });
const PRICES = { 'BTC-USD': 90000, 'ETH-USD': 3000, 'SOL-USD': 150 };
const krakenBody = {
  error: [],
  result: {
    XXBTZUSD: { a: ['90010', '1', '1'], b: ['89990', '1', '1'], c: ['90000', '0.1'] },
    XETHZUSD: { a: ['3001', '1', '1'], b: ['2999', '1', '1'], c: ['3000', '1'] },
    SOLUSD: { a: ['150.10', '1', '1'], b: ['149.90', '1', '1'], c: ['150', '10'] },
  },
};
const fetchOk = async () => ({ ok: true, status: 200, json: async () => structuredClone(krakenBody) });

function mockHelper(handlers = {}) {
  const calls = [];
  const execFileImpl = (file, args, _opts, cb) => {
    const command = args[1];
    let payload = null;
    if (command === 'place-order') payload = JSON.parse(readFileSync(args[2], 'utf8'));
    calls.push({ command, payload });
    const h = handlers[command];
    const res = typeof h === 'function'
      ? h(payload, calls.filter((c) => c.command === command).length)
      : h || { status: 200, body: {} };
    cb(res.status >= 300 ? new Error('exit 1') : null, JSON.stringify(res), '');
  };
  return { calls, execFileImpl };
}
function liveBot({ handlers = {}, fetchImpl = fetchOk, state = null, cfg = liveCfg() } = {}) {
  const helper = mockHelper({
    orders: { status: 200, body: { items: [] } },
    account: { status: 200, body: { equity: '100000' } },
    positions: { status: 200, body: { items: [] } },
    'place-order': { status: 202, body: { order: {}, receipt: {} } },
    ...handlers,
  });
  const client = new PredictedClient(cfg, {
    execFileImpl: helper.execFileImpl, sleep: async () => {}, random: () => 0,
  });
  const bot = new Bot(cfg, client, state || defaultState(100000), { log: () => {}, fetchImpl });
  return { bot, helper, cfg };
}
const pendingEntry = (id = `mf1.${C8}.5`, payload = null) => ({
  clientOrderId: id,
  payload: payload || {
    client_order_id: id, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
    type: 'market', time_in_force: 'gtc', notional: '1000.00',
  },
  slotId: 0, split: 1, symbol: 'BTC-USD', side: 'buy', notionalUsd: 1000,
  quantity: 0.01, priceRef: 90000, reason: 'rebalance',
  createdAt: new Date(RACE.startMs).toISOString(),
});

// QC-01: restart di slot yang sama (crash sesudah journal) wajib merekonsiliasi
// pending saat itu juga, bukan menunggu slot berikut (45 mnt / lewat deadline).
test('QC-01 pending direkonsiliasi pada restart slot sama + feed mati', async () => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 6; s.processedSlots = [0]; s.lastPriceSampleMs = RACE.startMs;
  s.pendingOrders = [pendingEntry()];
  const { bot, helper } = liveBot({ state: s });
  await bot.tick(RACE.startMs + 5 * 60_000);
  assert.equal(s.pendingOrders.length, 0, 'pending harus terkirim ulang di slot sama');
  assert.ok(helper.calls.some((c) => c.command === 'place-order'));

  const s2 = defaultState(100000);
  s2.commit8 = C8; s2.nextOrderN = 6; s2.processedSlots = [0];
  s2.pendingOrders = [pendingEntry()];
  const down = liveBot({ state: s2, fetchImpl: async () => { throw new Error('kraken down'); } });
  await down.bot.tick(RACE.startMs + 45 * 60_000);
  assert.equal(s2.pendingOrders.length, 0, 'reconcile tidak boleh menunggu feed harga');
});

// QC-02: halt drawdown tidak boleh membekukan pending flatten / sisa posisi.
test('QC-02 flatten 429 di-retry walau halted; posisi debu <1% ikut di-flatten', async () => {
  const s = defaultState(100000); s.peakEquity = 100000;
  let places = 0;
  const { bot } = liveBot({
    state: s,
    handlers: {
      account: { status: 200, body: { equity: '90000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.12345678' }] } },
      'place-order': () => (++places === 1
        ? { status: 429, body: { code: 'rate_limited' } }
        : { status: 202, body: {} }),
    },
  });
  await bot.tick(RACE.startMs);
  assert.equal(s.halted, true);
  assert.equal(s.pendingOrders.length, 1);
  await bot.tick(RACE.startMs + 45 * 60_000);
  assert.equal(s.pendingOrders.length, 0, 'pending flatten wajib dikirim ulang sesudah halt');
  assert.ok(places >= 2);

  const dust = defaultState(100000); dust.peakEquity = 100000;
  const d = liveBot({
    state: dust,
    handlers: {
      account: { status: 200, body: { equity: '90000' } },
      positions: {
        status: 200,
        body: { items: [
          { symbol: 'BTC-USD', qty: '0.005' }, // $450 = 0,5% equity
          { symbol: 'ETH-USD', qty: '0.1' }, // $300
          { symbol: 'SOL-USD', qty: '2' }, // $300
        ] },
      },
    },
  });
  const res = await d.bot.tick(RACE.startMs);
  assert.equal(res.orders.length, 3, 'flatten wajib menjual semua posisi, termasuk < deadband');
});

// QC-03: order rejected/open di venue bukan fill.
test('QC-03 rejected/open tidak dihitung fill (reconcile + ack)', async () => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 6; s.pendingOrders = [pendingEntry()];
  const { bot } = liveBot({
    state: s,
    handlers: {
      orders: { status: 200, body: { items: [{ client_order_id: `mf1.${C8}.5`, status: 'rejected' }] } },
    },
  });
  await bot.reconcilePending(1);
  assert.equal(s.ordersPlaced, 0);
  assert.equal(s.fillsBySplit[1], 0);
  assert.equal(s.ordersFailed, 1);

  const ack = liveBot({
    handlers: { 'place-order': { status: 202, body: { order: { status: 'rejected' }, receipt: {} } } },
  });
  await ack.bot.tick(RACE.startMs);
  assert.equal(ack.bot.state.fillsBySplit[1], 0, 'ack status rejected bukan fill');
});

// QC-04: pace mengejar defisit TOTAL >=10, bukan hanya target per split.
test('QC-04 feed mati slot 0-20 tetap mencapai total >=10 fills', async () => {
  const cfg = dryCfg(); const s = defaultState(100000); let fail = false;
  const bot = new Bot(cfg, new PredictedClient(cfg), s, {
    log: () => {},
    priceFn: (sym) => { if (fail) throw new Error('down'); return PRICES[sym]; },
  });
  for (let slot = 0; slot < 32; slot++) {
    fail = slot <= 20;
    await bot.tick(RACE.startMs + slot * 45 * 60_000);
  }
  assert.ok(s.fillsBySplit[1] + s.fillsBySplit[2] >= 10,
    `total fills ${s.fillsBySplit[1] + s.fillsBySplit[2]} < 10 (per split ${JSON.stringify(s.fillsBySplit)})`);
});

// QC-05: drawdown halt dini tidak boleh membuat min fills mustahil.
test('QC-05 osilasi +-30% + halt tetap menyelesaikan >=10 fills', async () => {
  const cfg = dryCfg(); const s = defaultState(100000);
  const bot = new Bot(cfg, new PredictedClient(cfg), s, {
    log: () => {},
    priceFn: (sym, t) => PRICES[sym] *
      (Math.floor((t - RACE.startMs) / (45 * 60_000)) % 2 ? 1.3 : 0.75),
  });
  for (let slot = 0; slot < 32; slot++) await bot.tick(RACE.startMs + slot * 45 * 60_000);
  assert.ok(s.fillsBySplit[1] + s.fillsBySplit[2] >= 10,
    `total fills ${s.fillsBySplit[1] + s.fillsBySplit[2]} < 10, halted=${s.halted}`);
});

// QC-06: state valid-JSON tapi tipe rusak = state rusak (live ditolak),
// bukan reset nextOrderN diam-diam ke 1 (n dobel).
test('QC-06 state tipe rusak ditandai corrupt, nextOrderN tidak reset diam-diam', () => {
  const dir = tmp(); const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({ version: 1, nextOrderN: '17', ordersPlaced: 16, commit8: C8 }));
  const s = loadState(file, 100000);
  assert.equal(s.recoveredFromCorrupt, true);
  writeFileSync(file, JSON.stringify({ version: 1, fillsBySplit: null, pendingOrders: [null], priceHistory: null }));
  assert.equal(loadState(file, 100000).recoveredFromCorrupt, true);
});

// QC-07: pending dari state wajib divalidasi ulang (commit8, simbol, ukuran)
// sebelum dikirim ulang apa adanya.
test('QC-07 pending commit8 asing / notional raksasa tidak dikirim ulang', async () => {
  const payload = {
    client_order_id: 'mf1.deadbeef.9', symbol: 'BTC-USD', asset_class: 'crypto',
    side: 'buy', type: 'market', time_in_force: 'gtc', notional: '999999.00',
  };
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 2; s.processedSlots = [0];
  s.pendingOrders = [pendingEntry(payload.client_order_id, payload)];
  const { bot, helper } = liveBot({ state: s });
  await bot.tick(RACE.startMs + 45 * 60_000);
  assert.ok(!helper.calls.some((c) => c.payload?.client_order_id === 'mf1.deadbeef.9'),
    'pending asing tidak boleh sampai helper');
});

// QC-08: payload shape menolak field asing + simbol di luar whitelist crypto race.
test('QC-08 assertPayloadShape menolak field asing dan simbol non-race', () => {
  const base = {
    client_order_id: `mf1.${C8}.1`, symbol: 'BTC-USD', asset_class: 'crypto',
    side: 'buy', type: 'market', time_in_force: 'gtc', notional: '10.00',
  };
  assert.throws(() => assertPayloadShape({ ...base, garbage_field: 1 }), /field|asing|tidak dikenal/i);
  assert.throws(() => assertPayloadShape({ ...base, symbol: 'AAPL' }), /symbol|simbol/i);
});

// QC-09: qty sell tidak pernah dibulatkan ke atas melebihi holding.
test('QC-09 sell qty dibulatkan ke bawah, tidak melebihi holding', () => {
  const sell = buildOrderPayload(
    { symbol: 'BTC-USD', side: 'sell', quantity: 0.123456789 }, liveCfg(), `mf1.${C8}.1`,
  );
  assert.ok(Number(sell.qty) <= 0.123456789, `qty ${sell.qty} > holding 0.123456789`);
});

// QC-10: config ketat — typo live/kill tidak diam-diam dry/non-kill,
// angka di luar akal ditolak.
test('QC-10 config menolak typo live/kill dan angka mustahil', () => {
  assert.throws(() => dryCfg({ PREDICTED_LIVE: 'true', PREDICTED_COMMIT8: C8 }), /PREDICTED_LIVE/);
  assert.throws(() => dryCfg({ PREDICTED_KILL: 'true' }), /PREDICTED_KILL/);
  assert.throws(() => dryCfg({ PREDICTED_MAX_RETRIES: '-1' }), /RETRIES/);
  assert.throws(() => dryCfg({ PREDICTED_TURNOVER_CAP_RACE: '100' }), /TURNOVER/);
  assert.throws(() => dryCfg({ PREDICTED_TARGET_FILLS_PER_SPLIT: '2.5' }), /TARGET_FILLS/);
  assert.throws(() => dryCfg({ PREDICTED_SYMBOLS: 'BTC-USD,BTC-USD' }), /duplikat|SYMBOLS/i);
});

// QC-11: feed aneh ditolak — crossed book, book nol + last basi, error string.
test('QC-11 Kraken crossed/stale/error-string ditolak', () => {
  const syms = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
  const crossed = structuredClone(krakenBody);
  crossed.result.XXBTZUSD.a = ['80000', '1', '1'];
  crossed.result.XXBTZUSD.b = ['90000', '1', '1'];
  crossed.result.XXBTZUSD.c = ['85000', '0.1'];
  assert.throws(() => parseKrakenTicker(crossed, syms));
  const stale = structuredClone(krakenBody);
  stale.result.XXBTZUSD.a = ['0', '0', '0'];
  stale.result.XXBTZUSD.b = ['0', '0', '0'];
  stale.result.XXBTZUSD.c = ['12345', '0.1'];
  assert.throws(() => parseKrakenTicker(stale, syms));
  const errStr = structuredClone(krakenBody);
  errStr.error = 'EGeneral:Internal error';
  assert.throws(() => parseKrakenTicker(errStr, syms));
});

// QC-12: Retry-After dari body di-cap (tidak tidur 24 jam pegang lock).
test('QC-12 retry_after body di-cap <= 120 detik', async () => {
  const sleeps = []; let n = 0;
  const helper = mockHelper({
    account: () => (++n === 1
      ? { status: 429, body: { code: 'rate_limited', details: { retry_after: 86400 } } }
      : { status: 200, body: { equity: '100000' } }),
  });
  const client = new PredictedClient(liveCfg(), {
    execFileImpl: helper.execFileImpl, sleep: async (ms) => sleeps.push(ms), random: () => 0,
  });
  await client.getAccount();
  assert.ok(sleeps.every((ms) => ms <= 120_000), `sleep ${sleeps} melebihi cap`);
});

// QC-13: bind hanya simbol race; limit tidak boleh di atas harga pasar simbol itu
// (reference price simbol lain = limit fill seketika).
test('QC-13 bind menolak simbol non-race', () => {
  const nonce = computeBindNonce('acct', 'agt');
  assert.throws(() => buildBindOrder({ nonce, symbol: 'AAPL', referencePrice: 200 }), /symbol|simbol/i);
});

// QC-14: rebalance besar tidak boleh membuat min fills mustahil secara diam-diam.
test('QC-14 rebalance 180m harga datar tetap >=10 fills (atau config ditolak)', async () => {
  let cfg;
  try {
    cfg = dryCfg({ PREDICTED_REBALANCE_MINUTES: '180' });
  } catch {
    return; // config menolak = perilaku benar
  }
  const res = await simulateRace(cfg, { priceFn: () => 100 });
  assert.ok(res.fillsTotal >= 10, `fills ${res.fillsTotal} < 10`);
});

// QC-15: slot terakhir tidak memaksa pace order bila total fills sudah cukup
// (variance + spread menit terakhir tanpa kebutuhan gate).
test('QC-15 pace slot terakhir mati bila total fills sudah >= target aman', async () => {
  const cfg = dryCfg(); const s = defaultState(100000);
  s.sim = {
    cashUsd: 88000,
    positions: {
      'BTC-USD': 0.04 * 100000 / 90000,
      'ETH-USD': 0.04 * 100000 / 3000,
      'SOL-USD': 0.04 * 100000 / 150,
    },
  };
  s.fillsBySplit = { 1: 9, 2: 6 }; s.ordersPlaced = 15; s.ordersTagged = 15; s.nextOrderN = 16;
  const bot = new Bot(cfg, new PredictedClient(cfg), s, {
    log: () => {}, priceFn: (sym) => PRICES[sym],
  });
  const res = await bot.tick(RACE.endMs - 45 * 60_000);
  assert.equal(res.orders.length, 0);
});

// QC-16: lock holder yang pid-nya masih hidup tidak dicuri hanya karena mtime tua.
test('QC-16 lock pid hidup tidak dicuri walau mtime > stale', () => {
  const dir = tmp(); const lockFile = join(dir, 'bot.lock');
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: 'lama' }));
  const old = new Date(Date.now() - 21 * 60_000);
  utimesSync(lockFile, old, old);
  assert.throws(() => acquireLock(lockFile), /Bot lain|lock/i);
});

// QC-17: checkpoint state (instruksi README) tidak boleh ikut ter-commit.
test('QC-17 .gitignore menahan state.checkpoint-*.json', () => {
  const gi = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(gi, /state\.checkpoint|state\.\*\.json|state-\*/);
});

// QC-18: cap turnover race menyisakan ruang pace min-fills (atau pace dikecualikan).
test('QC-18 pace tetap jalan saat turnover cap race tersisa 0,1%', () => {
  const cfg = dryCfg();
  const plan = planOrders({
    equity: 100000, prices: PRICES,
    positions: {
      'BTC-USD': 0.04 * 100000 / 90000,
      'ETH-USD': 0.04 * 100000 / 3000,
      'SOL-USD': 0.04 * 100000 / 150,
    },
    exposure: 0.12, action: 'none', fillsInSplit: 0, elapsedFrac: 0.99,
    turnoverUsedFrac: 0.799, cfg, slotId: 31,
  });
  assert.ok(plan.orders.length >= 1, `pace terblokir cap: ${plan.notes.join('; ')}`);
});
