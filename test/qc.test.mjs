// Test serangan QC: input jahat, data rusak, dan pagar keselamatan.
// File ini menggantikan qc2/qc3 lama; cakupannya adalah regresi semua
// kelas kegagalan yang pernah ditemukan ronde QC sebelumnya: feed
// beracun, state korup, lock dicuri, config typo, payload asing,
// drawdown, turnover, dan bind yang tidak aman.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  base32Decode,
  base32Encode,
  bindNonce,
  buildBindOrder,
  isBindNonce,
  isFarBelowTouch,
  validateBindPayload,
  validatePredictedRecord,
} from '../src/bind.mjs';
import { Bot } from '../src/bot.mjs';
import { PredictedClient } from '../src/client.mjs';
import { loadConfig } from '../src/config.mjs';
import {
  FeedError,
  checkPriceJumps,
  fetchKrakenPrices,
  parseKrakenTicker,
} from '../src/feed.mjs';
import { LockError, acquireLock, isPidAlive } from '../src/lock.mjs';
import {
  defaultState,
  loadState,
  saveState,
  validateState,
} from '../src/state.mjs';
import {
  exposureAfterDrawdown,
  planFlatten,
  planPaceOrders,
  planRebalance,
} from '../src/strategy.mjs';

const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];

function tickerBody(mutator) {
  const body = {
    error: [],
    result: {
      XXBTZUSD: { a: ['90045'], b: ['89955'], c: ['90000'] },
      XETHZUSD: { a: ['3001.5'], b: ['2998.5'], c: ['3000'] },
      SOLUSD: { a: ['180.09'], b: ['179.91'], c: ['180'] },
    },
  };
  mutator?.(body);
  return body;
}

describe('feed beracun ditolak', () => {
  test('ticker sehat menghasilkan mid', () => {
    const prices = parseKrakenTicker(tickerBody(), SYMBOLS);
    assert.equal(prices['BTC-USD'].mid, 90_000);
  });

  test('error Kraken bentuk apa pun ditolak', () => {
    assert.throws(
      () => parseKrakenTicker(tickerBody((b) => { b.error = ['EGeneral:Invalid arguments']; }), SYMBOLS),
      FeedError,
    );
    assert.throws(
      () => parseKrakenTicker(tickerBody((b) => { b.error = 'rusak'; }), SYMBOLS),
      FeedError,
    );
  });

  test('book crossed, spread lebar, simbol hilang ditolak', () => {
    assert.throws(
      () => parseKrakenTicker(tickerBody((b) => { b.result.XXBTZUSD.b = ['91000']; }), SYMBOLS),
      /crossed/,
    );
    assert.throws(
      () => parseKrakenTicker(tickerBody((b) => { b.result.SOLUSD.a = ['200']; }), SYMBOLS),
      /spread/,
    );
    assert.throws(
      () => parseKrakenTicker(tickerBody((b) => { delete b.result.XETHZUSD; }), SYMBOLS),
      /kehilangan/,
    );
  });

  test('last trade menyimpang jauh dari mid ditolak', () => {
    assert.throws(
      () => parseKrakenTicker(tickerBody((b) => { b.result.XXBTZUSD.c = ['10000']; }), SYMBOLS),
      /menyimpang/,
    );
  });

  test('harga nol/negatif/NaN ditolak', () => {
    for (const bad of ['0', '-5', 'abc', '']) {
      assert.throws(
        () => parseKrakenTicker(tickerBody((b) => { b.result.SOLUSD.a = [bad]; }), SYMBOLS),
        FeedError,
      );
    }
  });

  test('fetch HTTP error dan JSON rusak menjadi FeedError', async () => {
    await assert.rejects(
      () => fetchKrakenPrices({
        symbols: SYMBOLS,
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      }),
      /HTTP 503/,
    );
    await assert.rejects(
      () => fetchKrakenPrices({
        symbols: SYMBOLS,
        fetchImpl: async () => ({
          ok: true, status: 200,
          json: async () => { throw new Error('bukan json'); },
        }),
      }),
      FeedError,
    );
  });

  test('lompatan >60% terdeteksi', () => {
    const jumps = checkPriceJumps(
      { 'BTC-USD': { mid: 10_000 } },
      { 'BTC-USD': 90_000 },
    );
    assert.equal(jumps.length, 1);
    assert.deepEqual(checkPriceJumps({ 'BTC-USD': { mid: 91_000 } }, { 'BTC-USD': 90_000 }), []);
  });
});

describe('config typo gagal keras', () => {
  test('boolean env selain 1/0 ditolak', () => {
    assert.throws(() => loadConfig({ PREDICTED_LIVE: 'true' }), /persis/);
    assert.throws(() => loadConfig({ PREDICTED_KILL: 'yes' }), /persis/);
  });

  test('commit8 cacat dan placeholder live ditolak', () => {
    assert.throws(() => loadConfig({ PREDICTED_COMMIT8: 'xyz' }), /8 hex/);
    assert.throws(
      () => loadConfig({ PREDICTED_LIVE: '1', PREDICTED_COMMIT8: '00000000' }),
      /placeholder/,
    );
    assert.equal(loadConfig({}).commit8, 'adfb00e3');
  });

  test('simbol asing/duplikat dan angka ngawur ditolak', () => {
    assert.throws(() => loadConfig({ PREDICTED_SYMBOLS: 'DOGE-USD' }), /whitelist/);
    assert.throws(() => loadConfig({ PREDICTED_SYMBOLS: 'BTC-USD,BTC-USD' }), /duplikat/);
    assert.throws(() => loadConfig({ PREDICTED_MIN_NOTIONAL_USD: 'banyak' }), /angka/);
    assert.throws(() => loadConfig({ PREDICTED_TARGET_FILLS_PER_SPLIT: '3' }), /minimal/);
  });

  test('exposure di luar 5-20% ditolak config', () => {
    assert.throws(() => loadConfig({ PREDICTED_MAX_EXPOSURE: '0.5' }), /maksimal/);
    assert.throws(() => loadConfig({ PREDICTED_MIN_EXPOSURE: '0.001' }), /minimal/);
  });
});

describe('lock anti dobel proses', () => {
  test('lock milik pid hidup tidak dicuri', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'predicted-lock-'));
    const lockPath = join(dir, 'bot.lock');
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: 'x' }));
    // Pid kita sendiri hidup, tapi acquire dari proses yang sama tetap
    // harus menolak: dua tick dalam satu proses pun tidak boleh bareng.
    await assert.rejects(() => acquireLock(lockPath), LockError);
  });

  test('lock pid mati diambil alih, release membersihkan', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'predicted-lock-'));
    const lockPath = join(dir, 'bot.lock');
    await writeFile(lockPath, JSON.stringify({ pid: 999_999, acquiredAt: 'x' }));
    assert.equal(isPidAlive(999_999), false);
    const release = await acquireLock(lockPath);
    const holder = JSON.parse(await readFile(lockPath, 'utf8'));
    assert.equal(holder.pid, process.pid);
    await release();
    await assert.rejects(() => readFile(lockPath, 'utf8'), /ENOENT/);
    await release(); // idempotent
  });

  test('lock isi rusak yang masih muda tidak direbut', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'predicted-lock-'));
    const lockPath = join(dir, 'bot.lock');
    await writeFile(lockPath, 'bukan json');
    await assert.rejects(() => acquireLock(lockPath), /tidak terbaca/);
  });
});

describe('state validation menyerang balik', () => {
  test('fills melebihi placed ditolak', () => {
    const state = defaultState();
    state.totalFills = 5;
    state.placedOrders = 2;
    assert.throws(() => validateState(state), /melebihi/);
  });

  test('pending duplikat dan n tidak konsisten ditolak', () => {
    const entry = {
      clientOrderId: 'mf1.adfb00e3.1', symbol: 'BTC-USD', side: 'buy',
      notionalUsd: 100, journaledAt: new Date().toISOString(), payload: {},
    };
    const dup = defaultState();
    dup.nextOrderN = 3;
    dup.placedOrders = 2;
    dup.pending = [entry, { ...entry }];
    assert.throws(() => validateState(dup), /duplikat/);

    const inconsistent = defaultState();
    inconsistent.nextOrderN = 1;
    inconsistent.pending = [entry];
    assert.throws(() => validateState(inconsistent), /nextOrderN/);
  });

  test('holdings simbol asing dan sampel rusak ditolak', () => {
    const state = defaultState();
    state.holdings = { 'DOGE-USD': 10 };
    assert.throws(() => validateState(state), /asing/);
    const badSample = defaultState();
    badSample.priceSamples = [{ t: 1, symbol: 'BTC-USD', price: -1 }];
    assert.throws(() => validateState(badSample), /sampel/);
  });

  test('save/load bolak-balik mempertahankan penghitung', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'predicted-state-'));
    const path = join(dir, 'state.json');
    const state = defaultState(1_700_000_000_000);
    state.nextOrderN = 9;
    state.placedOrders = 8;
    state.totalFills = 8;
    await saveState(path, state);
    const loaded = await loadState(path);
    assert.equal(loaded.created, false);
    assert.equal(loaded.state.nextOrderN, 9);
    assert.equal(loaded.state.totalFills, 8);
  });
});

describe('pagar strategi', () => {
  const config = loadConfig({}, {});

  test('drawdown halve lalu flatten', () => {
    assert.deepEqual(
      exposureAfterDrawdown({ exposure: 0.12, drawdown: 0.01, config }),
      { exposure: 0.12, mode: 'normal' },
    );
    assert.deepEqual(
      exposureAfterDrawdown({ exposure: 0.12, drawdown: 0.025, config }),
      { exposure: 0.06, mode: 'halved' },
    );
    assert.deepEqual(
      exposureAfterDrawdown({ exposure: 0.12, drawdown: 0.04, config }),
      { exposure: 0, mode: 'flatten' },
    );
  });

  test('flatten menjual semua termasuk debu, qty dibulatkan ke bawah', () => {
    const intents = planFlatten({
      holdings: { 'BTC-USD': 0.123456789, 'ETH-USD': 0.000000001, 'SOL-USD': 0 },
      prices: { 'BTC-USD': 90_000, 'ETH-USD': 3_000, 'SOL-USD': 180 },
    });
    assert.equal(intents.length, 1);
    assert.equal(intents[0].qty, 0.12345678);
    assert.ok(intents[0].qty <= 0.123456789);
  });

  test('turnover budget membatasi rebalance', () => {
    const intents = planRebalance({
      equity: 100_000,
      positionValues: { 'BTC-USD': 0, 'ETH-USD': 0, 'SOL-USD': 0 },
      prices: { 'BTC-USD': 90_000, 'ETH-USD': 3_000, 'SOL-USD': 180 },
      exposure: 0.12, config, turnoverBudgetUsd: 500,
    });
    const total = intents.reduce((sum, i) => sum + i.notionalUsd, 0);
    assert.ok(total <= 500);
  });

  test('pace order bergiliran simbol dan kecil', () => {
    const intents = planPaceOrders({ count: 4, equity: 100_000, config, cursor: 1 });
    assert.deepEqual(
      intents.map((i) => i.symbol),
      ['ETH-USD', 'SOL-USD', 'BTC-USD', 'ETH-USD'],
    );
    assert.ok(intents.every((i) => i.notionalUsd === 400 && i.side === 'buy'));
  });

  test('equity kecil: pace diskalakan, tidak meledak', () => {
    const intents = planPaceOrders({ count: 1, equity: 100, config, cursor: 0 });
    assert.ok(intents[0].notionalUsd <= 1);
  });
});

describe('bind aman', () => {
  const identity = {
    handle: 'kiwkiw-steady-race',
    makefunAccountId: 'acc-123',
    agentId: 'agt-456',
  };

  test('base32 bolak-balik dan nonce deterministik', () => {
    const data = Buffer.from('halo predicted', 'utf8');
    assert.deepEqual(base32Decode(base32Encode(data)), data);
    const nonce = bindNonce(identity);
    assert.ok(isBindNonce(nonce));
    assert.equal(bindNonce(identity), nonce);
    assert.notEqual(bindNonce({ ...identity, agentId: 'agt-lain' }), nonce);
  });

  test('order bind 1% referensi, far below touch, notional kecil', () => {
    const order = buildBindOrder({ ...identity, referencePrice: 90_000 });
    assert.equal(order.limit_price, '900.00');
    assert.ok(isFarBelowTouch(900, 90_000));
    assert.ok(Number(order.qty) * 900 <= 10.01);
    assert.equal(order.time_in_force, 'gtc');
  });

  test('payload bind raksasa / asing / tidak far-below ditolak', () => {
    const order = buildBindOrder({ ...identity, referencePrice: 90_000 });
    assert.throws(
      () => validateBindPayload({ ...order, qty: '1000' }),
      /cap/,
    );
    assert.throws(
      () => validateBindPayload({ ...order, symbol: 'DOGE-USD' }),
      /asing/,
    );
    assert.throws(
      () => validateBindPayload(order, { referencePrice: 1_000 }),
      /jauh di bawah/,
    );
    assert.throws(
      () => buildBindOrder({ ...identity, symbol: 'DOGE-USD', referencePrice: 1 }),
      /whitelist/,
    );
  });

  test('record PREDICTED divalidasi, receipt tidak cocok ditolak', () => {
    const order = buildBindOrder({ ...identity, referencePrice: 90_000 });
    const record = {
      handle: identity.handle,
      order,
      receipt: { client_order_id: order.client_order_id, order_id: 'ord_1' },
    };
    assert.equal(validatePredictedRecord(record), record);
    assert.throws(
      () => validatePredictedRecord({
        ...record, receipt: { client_order_id: 'mf1:lain' },
      }),
      /tidak cocok/,
    );
  });
});

describe('bot menolak keadaan berbahaya', () => {
  test('reject beruntun memicu circuit breaker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'predicted-breaker-'));
    const config = loadConfig({}, {
      workDir: dir,
      statePath: join(dir, 'state.json'),
      killPath: join(dir, 'KILL'),
      lockPath: join(dir, 'bot.lock'),
    });
    const state = defaultState(Date.UTC(2026, 11, 22, 13, 0, 0));
    state.consecutiveRejects = 6;
    await saveState(config.statePath, state);
    const bot = new Bot({
      config,
      client: new PredictedClient({ env: {} }),
      fetchImpl: async () => ({
        ok: true, status: 200,
        json: async () => tickerBody(),
      }),
      nowFn: () => Date.UTC(2026, 11, 22, 13, 0, 0),
      logger: { log: () => {}, warn: () => {} },
    });
    const summary = await bot.tick();
    assert.equal(summary.ordersPlaced, 0);
  });

  test('di luar jendela race nol order baru', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'predicted-window-'));
    const config = loadConfig({
      PREDICTED_RACE_START: '2026-12-22T12:00:00Z',
      PREDICTED_RACE_END: '2026-12-23T12:00:00Z',
    }, {
      workDir: dir,
      statePath: join(dir, 'state.json'),
      killPath: join(dir, 'KILL'),
      lockPath: join(dir, 'bot.lock'),
    });
    const bot = new Bot({
      config,
      client: new PredictedClient({ env: {} }),
      fetchImpl: async () => { throw new Error('tidak boleh fetch'); },
      nowFn: () => Date.UTC(2026, 11, 22, 10, 0, 0),
      logger: { log: () => {}, warn: () => {} },
    });
    const summary = await bot.tick();
    assert.equal(summary.action, 'before-race');
    assert.equal(summary.ordersPlaced, 0);
  });
});
