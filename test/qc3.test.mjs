// Regresi QC-FINAL ronde 4 (F1/F2) — assert perilaku BENAR sesudah fix.
// Jalankan: node --test test/qc3.test.mjs
// Mock/temp saja: nol jaringan, nol helper asli, nol order, nol key.
// Test lama (bot/qc/qc2) tidak diubah/dilemahkan.
//
// F1: helper orders gagal + pending flatten belum landed tidak boleh
// memacetkan flatten: kirim ulang pending flatten tervalidasi payload+id
// sama persis (idempotent), pending normal tetap ditahan, anti-duplikat
// plan tidak menekan kirim-ulang itu.
// F2: halted + helper account gagal tidak boleh memacetkan flatten:
// positions diambil independen, flatten qty-exact jalan equity fallback.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Bot } from '../src/bot.mjs';
import { PredictedClient } from '../src/client.mjs';
import { loadConfig, RACE } from '../src/config.mjs';
import { defaultState } from '../src/state.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'predicted-qc3-'));
const C8 = 'abcd1234';
const liveCfg = (extra = {}) => loadConfig({
  PREDICTED_STATE_FILE: join(tmp(), 'state.json'),
  PREDICTED_KILL_FILE: join(tmp(), 'KILL'),
  PREDICTED_LOCK_FILE: join(tmp(), 'bot.lock'),
  PREDICTED_RETRY_BASE_MS: '1',
  PREDICTED_LIVE: '1', PREDICTED_COMMIT8: C8,
  ...extra,
});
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
    'place-order': { status: 202, body: { order: { status: 'filled' } } },
    ...handlers,
  });
  const client = new PredictedClient(cfg, {
    execFileImpl: helper.execFileImpl, sleep: async () => {}, random: () => 0,
  });
  const bot = new Bot(cfg, client, state || defaultState(100000), {
    log: () => {}, fetchImpl,
  });
  return { bot, helper, cfg };
}
const buyEntry = (id = `mf1.${C8}.5`) => ({
  clientOrderId: id,
  payload: {
    client_order_id: id, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
    type: 'market', time_in_force: 'gtc', notional: '1000.00',
  },
  slotId: 0, split: 1, symbol: 'BTC-USD', side: 'buy', notionalUsd: 1000,
  quantity: 0.01111111, priceRef: 90000, reason: 'rebalance',
  createdAt: new Date(RACE.startMs).toISOString(),
});
const flattenEntry = (id = `mf1.${C8}.6`, qty = '0.1') => ({
  clientOrderId: id,
  payload: {
    client_order_id: id, symbol: 'BTC-USD', asset_class: 'crypto', side: 'sell',
    type: 'market', time_in_force: 'gtc', qty,
  },
  slotId: 0, split: 1, symbol: 'BTC-USD', side: 'sell',
  notionalUsd: Number(qty) * 90000,
  quantity: Number(qty), priceRef: 90000, reason: 'flatten-drawdown-stop',
  createdAt: new Date(RACE.startMs).toISOString(),
});
const places = (helper) => helper.calls.filter((c) => c.command === 'place-order');
const callsOf = (helper, command) => helper.calls.filter((c) => c.command === command);
const baseState = (extra = {}) => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 7; s.processedSlots = [0]; s.peakEquity = 100000;
  return Object.assign(s, extra);
};
const SLOT = 45 * 60_000;

// --- F1: orders gagal + pending flatten ---

test('F1 repro non-halt: orders 500, pending flatten terkirim ulang 1x id sama, 2 slot tanpa duplikat', async () => {
  const s = baseState({ pendingOrders: [flattenEntry()] });
  const originalPayload = structuredClone(s.pendingOrders[0].payload);
  let posOpen = true; // venue konsisten antar-slot: fill menutup posisi
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 200, body: { equity: '80000' } },
      positions: () => ({
        status: 200,
        body: { items: posOpen ? [{ symbol: 'BTC-USD', qty: '0.1' }] : [] },
      }),
      'place-order': () => { posOpen = false; return { status: 202, body: { order: { status: 'filled' } } }; },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  await bot.tick(RACE.startMs + 2 * SLOT);
  assert.equal(places(helper).length, 1, 'flatten wajib terkirim walau orders 500');
  assert.equal(places(helper)[0].payload.client_order_id, `mf1.${C8}.6`);
  assert.deepEqual(places(helper)[0].payload, originalPayload, 'payload+id sama persis (idempotent)');
  assert.equal(s.pendingOrders.length, 0);
  assert.equal(s.halted, true, 'drawdown stop tetap dievaluasi');
});

test('F1 repro halted: orders 500 sejak awal, 3 slot flatten tetap 1x id sama', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', pendingOrders: [flattenEntry()] });
  let posOpen = true;
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 200, body: { equity: '80000' } },
      positions: () => ({
        status: 200,
        body: { items: posOpen ? [{ symbol: 'BTC-USD', qty: '0.1' }] : [] },
      }),
      'place-order': () => { posOpen = false; return { status: 202, body: { order: { status: 'filled' } } }; },
    },
  });
  for (let slot = 1; slot <= 3; slot++) await bot.tick(RACE.startMs + slot * SLOT);
  assert.equal(places(helper).length, 1);
  assert.equal(places(helper)[0].payload.client_order_id, `mf1.${C8}.6`);
  assert.equal(s.pendingOrders.length, 0);
});

test('F1 orders 500: pending normal ditahan, flatten jalan, positions basi tick sama tidak plan duplikat', async () => {
  const s = baseState({ pendingOrders: [buyEntry(), flattenEntry()] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 200, body: { equity: '80000' } },
      // Basi sepanjang tick: posisi masih tampil walau flatten filled.
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  assert.equal(places(helper).length, 1, 'hanya flatten, tanpa buy dan tanpa flatten kedua .7');
  assert.equal(places(helper)[0].payload.client_order_id, `mf1.${C8}.6`);
  assert.deepEqual(s.pendingOrders.map((p) => p.clientOrderId), [`mf1.${C8}.5`],
    'pending normal tetap di journal, tidak dikirim tanpa cek venue');
});

test('F1 ack open: slot berikut kirim ulang id yang sama persis, tidak pernah n baru', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', pendingOrders: [flattenEntry()] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
      'place-order': { status: 202, body: { order: { status: 'open' } } },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  await bot.tick(RACE.startMs + 2 * SLOT);
  assert.equal(places(helper).length, 2, 'satu percobaan per slot');
  assert.ok(places(helper).every((c) => c.payload.client_order_id === `mf1.${C8}.6`),
    'selalu id journal yang sama (idempotent)');
  assert.deepEqual(places(helper)[1].payload, places(helper)[0].payload);
  assert.equal(s.pendingOrders.length, 1, 'journal dipertahankan selama ack open');
});

test('F1 orders 500 + flatten tamper: dikarantina, qty tamper tidak dikirim', async () => {
  const tamper = flattenEntry();
  tamper.payload = { ...tamper.payload, qty: '100' }; // != quantity entri 0.1
  const s = baseState({ pendingOrders: [tamper] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  // Flatten tamper tidak dikirim; flatten BARU qty-exact dari positions
  // hasil drawdown stop boleh jalan dengan n baru — yang dilarang qty 100.
  assert.ok(places(helper).every((c) => c.payload.qty !== '100'));
  assert.equal(s.quarantinedOrders.length, 1);
});

test('F1 orders body rusak (parse gagal): flatten tetap kirim ulang id sama', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', pendingOrders: [flattenEntry()] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 200, body: { unexpected: true } },
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [] } },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  assert.equal(places(helper).length, 1);
  assert.equal(places(helper)[0].payload.client_order_id, `mf1.${C8}.6`);
});

test('F1 sesudah race (split 3): orders 500 tidak memicu kirim ulang apa pun', async () => {
  const s = baseState({ pendingOrders: [flattenEntry()] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: { orders: { status: 500, body: { code: 'down' } } },
  });
  const res = await bot.tick(RACE.endMs);
  assert.equal(res.action, 'race-over');
  assert.equal(places(helper).length, 0);
  assert.equal(s.pendingOrders.length, 1);
});

// --- F2: halted + account gagal ---

test('F2 repro: halted + account 500, positions diambil, flatten qty-exact 1x equity fallback peak', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', processedSlots: [] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      account: { status: 500, body: { code: 'down' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.12345678' }] } },
    },
  });
  const res = await bot.tick(RACE.startMs);
  assert.ok(callsOf(helper, 'positions').length >= 1, 'positions wajib diambil independen account');
  assert.ok(callsOf(helper, 'account').length >= 1);
  assert.equal(places(helper).length, 1, 'flatten wajib jalan walau account 500');
  assert.equal(places(helper)[0].payload.side, 'sell');
  assert.equal(places(helper)[0].payload.qty, '0.12345678', 'qty exact string positions');
  assert.equal(res.equity, 100000, 'equity fallback peakEquity');
  assert.equal(s.haltReason, 'uji halt', 'alasan halt lama tidak ditimpa equity fallback');
});

test('F2 halted + account 500 + feed mati tanpa sampel: flatten qty-exact tetap jalan', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', processedSlots: [], peakEquity: null });
  const { bot, helper } = liveBot({
    state: s,
    fetchImpl: async () => { throw new Error('kraken down'); },
    handlers: {
      account: { status: 500, body: { code: 'down' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  const res = await bot.tick(RACE.startMs);
  assert.equal(places(helper).length, 1);
  assert.equal(places(helper)[0].payload.qty, '0.1');
  assert.ok(res.equity > 0, 'equity fallback wajib >0 buat planOrders');
});

test('F2 halted + account 500 + posisi kosong: pace tidak jalan di equity fallback', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', processedSlots: [] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      account: { status: 500, body: { code: 'down' } },
      positions: { status: 200, body: { items: [] } },
    },
  });
  // Slot 20: pace halt mendesak bila equity sehat.
  const res = await bot.tick(RACE.startMs + 20 * SLOT);
  assert.equal(res.action, 'helper-failed');
  assert.equal(places(helper).length, 0, 'nol pace di atas equity fallback');
  assert.ok(callsOf(helper, 'positions').length >= 1);
});

test('F2 halted + positions 500: helper-failed, nol order buta', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', processedSlots: [] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 500, body: { code: 'down' } },
    },
  });
  const res = await bot.tick(RACE.startMs);
  assert.equal(res.action, 'helper-failed');
  assert.equal(places(helper).length, 0);
});

test('F2 non-halt + account 500: tetap helper-failed (drawdown tidak diketahui, bukan bug)', async () => {
  const s = baseState({ processedSlots: [] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      account: { status: 500, body: { code: 'down' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  const res = await bot.tick(RACE.startMs);
  assert.equal(res.action, 'helper-failed');
  assert.equal(places(helper).length, 0);
});

// --- Kombinasi F1+F2 + cheap duplicate ---

test('F1+F2 halted + orders 500 + account 500 + pending flatten: kirim ulang 1x id sama saja', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', pendingOrders: [flattenEntry()] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 500, body: { code: 'down' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  assert.equal(places(helper).length, 1);
  assert.equal(places(helper)[0].payload.client_order_id, `mf1.${C8}.6`);
  assert.ok(callsOf(helper, 'positions').length >= 1);
});

test('F1+F2 halted tanpa pending + orders 500 + account 500: flatten baru qty-exact tetap jalan', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', processedSlots: [] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 500, body: { code: 'down' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs);
  assert.equal(places(helper).length, 1, 'seed/account gagal tidak memacetkan flatten halt');
  assert.equal(places(helper)[0].payload.qty, '0.1');
  assert.equal(places(helper)[0].payload.client_order_id, `mf1.${C8}.7`);
});

test('cheap ack flatten filled + positions basi tick sama: tidak plan flatten kedua', async () => {
  const s = baseState({ pendingOrders: [flattenEntry()] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 200, body: { items: [] } },
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  assert.equal(places(helper).length, 1, 'satu sell ekonomi per posisi per slot');
  assert.equal(places(helper)[0].payload.client_order_id, `mf1.${C8}.6`);
});

test('F1 orders 500 + rejectBreaker aktif + flatten 2 simbol: keduanya tetap terkirim', async () => {
  const eth = flattenEntry(`mf1.${C8}.7`, '2');
  eth.symbol = 'ETH-USD';
  eth.payload = { ...eth.payload, symbol: 'ETH-USD' };
  eth.priceRef = 3000; eth.notionalUsd = 6000;
  const s = baseState({
    halted: true, haltReason: 'uji halt', rejectBreaker: true, rejectStreak: 6,
    nextOrderN: 8, pendingOrders: [flattenEntry(), eth],
  });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [] } },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  assert.deepEqual(
    places(helper).map((c) => c.payload.client_order_id),
    [`mf1.${C8}.6`, `mf1.${C8}.7`],
    'breaker pengecualian flatten berlaku juga saat orders gagal',
  );
});

test('F1 orders 500 + dua pending flatten id beda simbol sama: kirim satu, satu ditahan journal', async () => {
  const s = baseState({
    halted: true, haltReason: 'uji halt', nextOrderN: 8,
    pendingOrders: [flattenEntry(), flattenEntry(`mf1.${C8}.7`)],
  });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  assert.equal(places(helper).length, 1, 'satu sell ekonomi per simbol per reconcile');
  assert.deepEqual(s.pendingOrders.map((p) => p.clientOrderId), [`mf1.${C8}.7`]);
});

test('F1 ack 429: journal dipertahankan, slot berikut id sama, tanpa plan duplikat', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', pendingOrders: [flattenEntry()] });
  let n = 0;
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 500, body: { code: 'down' } },
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
      'place-order': () => (++n === 1
        ? { status: 429, body: { code: 'rate_limited' } }
        : { status: 202, body: { order: { status: 'filled' } } }),
    },
  });
  await bot.tick(RACE.startMs + SLOT);
  assert.equal(s.pendingOrders.length, 1);
  await bot.tick(RACE.startMs + 2 * SLOT);
  assert.equal(places(helper).length, 2);
  assert.ok(places(helper).every((c) => c.payload.client_order_id === `mf1.${C8}.6`));
  assert.equal(s.pendingOrders.length, 0);
});

test('F2 halted + account body rusak + posisi 2 simbol: flatten keduanya qty-exact', async () => {
  const s = baseState({ halted: true, haltReason: 'uji halt', processedSlots: [] });
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      account: { status: 200, body: { unexpected: true } },
      positions: {
        status: 200,
        body: {
          items: [
            { symbol: 'BTC-USD', qty: '0.1' },
            { symbol: 'ETH-USD', qty: '2.5' },
          ],
        },
      },
    },
  });
  await bot.tick(RACE.startMs);
  assert.deepEqual(
    places(helper).map((c) => `${c.payload.symbol}:${c.payload.qty}`).sort(),
    ['BTC-USD:0.1', 'ETH-USD:2.5'],
  );
});
