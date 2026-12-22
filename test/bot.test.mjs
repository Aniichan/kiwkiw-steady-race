// Test bot: tagging monoton, journal idempotent, kill switch,
// dry-run tanpa order venue, vol-target clamp, pace split, state korup.
// Semua I/O di-mock: fetch Kraken palsu, klien simulasi, state di tmp.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { Bot, parseBotArgs, simulate } from '../src/bot.mjs';
import { PredictedClient } from '../src/client.mjs';
import { loadConfig } from '../src/config.mjs';
import { defaultState, loadState, saveState } from '../src/state.mjs';
import {
  paceOrdersNeeded,
  planRebalance,
  realizedVolDaily,
  splitInfo,
  targetExposure,
  wibDayKey,
} from '../src/strategy.mjs';

const PRICES = { 'BTC-USD': 90_000, 'ETH-USD': 3_000, 'SOL-USD': 180 };
const RESULT_KEYS = { 'BTC-USD': 'XXBTZUSD', 'ETH-USD': 'XETHZUSD', 'SOL-USD': 'SOLUSD' };

function krakenFetch(prices = PRICES) {
  return async () => {
    const result = {};
    for (const [symbol, mid] of Object.entries(prices)) {
      result[RESULT_KEYS[symbol]] = {
        a: [String(mid * 1.0005)], b: [String(mid * 0.9995)], c: [String(mid)],
      };
    }
    return { ok: true, status: 200, json: async () => ({ error: [], result }) };
  };
}

async function makeBot({ nowMs, env = {}, client, fetchImpl } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'predicted-bot-test-'));
  const config = loadConfig(env, {
    workDir: dir,
    statePath: join(dir, 'state.json'),
    killPath: join(dir, 'KILL'),
    lockPath: join(dir, 'bot.lock'),
  });
  const bot = new Bot({
    config,
    client: client ?? new PredictedClient({ env: {}, simEquity: config.simEquityUsd }),
    fetchImpl: fetchImpl ?? krakenFetch(),
    nowFn: () => nowMs,
    logger: { log: () => {}, warn: () => {} },
  });
  return { bot, config, dir };
}

// 2026-12-22T13:00Z = 20:00 WIB, awal split1.
const SPLIT1_EVENING = Date.UTC(2026, 11, 22, 13, 0, 0);
// 2026-12-23T11:30Z = 18:30 WIB, 30 menit sebelum split2 berakhir.
const SPLIT2_LATE = Date.UTC(2026, 11, 23, 11, 30, 0);

describe('split dan pace', () => {
  test('split1 19:00-07:00 WIB, split2 07:00-19:00 WIB', () => {
    const evening = splitInfo(SPLIT1_EVENING);
    assert.equal(evening.name, 'split1');
    assert.equal(evening.minutesIntoSplit, 60);
    // 02:00 WIB dini hari masih split1 dengan jangkar tanggal kemarin.
    const afterMidnight = splitInfo(Date.UTC(2026, 11, 22, 19, 0, 0));
    assert.equal(afterMidnight.name, 'split1');
    assert.equal(afterMidnight.key, evening.key);
    const late = splitInfo(SPLIT2_LATE);
    assert.equal(late.name, 'split2');
    assert.equal(late.minutesRemaining, 30);
    assert.equal(wibDayKey(SPLIT1_EVENING), '2026-12-22');
  });

  test('pace mengejar defisit makin mendesak di akhir split', () => {
    assert.equal(paceOrdersNeeded({
      fillsThisSplit: 6, minutesRemaining: 10, targetFillsPerSplit: 6,
    }), 0);
    assert.equal(paceOrdersNeeded({
      fillsThisSplit: 0, minutesRemaining: 700, targetFillsPerSplit: 6,
    }), 0);
    assert.equal(paceOrdersNeeded({
      fillsThisSplit: 2, minutesRemaining: 30, targetFillsPerSplit: 6,
    }), 3);
    assert.equal(paceOrdersNeeded({
      fillsThisSplit: 5, minutesRemaining: 30, targetFillsPerSplit: 6,
    }), 1);
  });
});

describe('vol-target', () => {
  const config = loadConfig({}, {});

  test('exposure di-clamp 5-20%', () => {
    assert.equal(targetExposure({ volDaily: 0.001, config }), 0.20);
    assert.equal(targetExposure({ volDaily: 0.20, config }), 0.05);
    assert.ok(Math.abs(targetExposure({ volDaily: 0.05, config }) - 0.12) < 1e-9);
    assert.ok(Math.abs(targetExposure({ volDaily: 0.04, config }) - 0.15) < 1e-9);
  });

  test('vol tidak diketahui memakai default 12%', () => {
    assert.equal(targetExposure({ volDaily: null, config }), 0.12);
    assert.equal(targetExposure({ volDaily: 0, config }), 0.12);
  });

  test('vol terealisasi dari sampel; sampel kurang = null', () => {
    const samples = [];
    let price = 90_000;
    for (let i = 0; i < 20; i += 1) {
      price *= i % 2 === 0 ? 1.001 : 0.999;
      samples.push({ t: i * 600_000, symbol: 'BTC-USD', price });
    }
    const vol = realizedVolDaily(samples, 'BTC-USD');
    assert.ok(vol > 0 && vol < 0.2);
    assert.equal(realizedVolDaily(samples.slice(0, 3), 'BTC-USD'), null);
    assert.equal(realizedVolDaily(samples, 'ETH-USD'), null);
  });

  test('rebalance hanya bila deviasi melewati deadband', () => {
    const atTarget = planRebalance({
      equity: 100_000,
      positionValues: { 'BTC-USD': 4000, 'ETH-USD': 4000, 'SOL-USD': 4000 },
      prices: PRICES, exposure: 0.12, config,
    });
    assert.deepEqual(atTarget, []);
    const fromZero = planRebalance({
      equity: 100_000,
      positionValues: { 'BTC-USD': 0, 'ETH-USD': 0, 'SOL-USD': 0 },
      prices: PRICES, exposure: 0.12, config,
    });
    assert.ok(fromZero.length >= 2);
    const total = fromZero.reduce((sum, i) => sum + i.notionalUsd, 0);
    assert.ok(total <= 100_000 * config.maxTurnoverPerTick + 0.01);
    assert.ok(fromZero.every((i) => i.side === 'buy'));
  });
});

describe('tick dry-run', () => {
  test('tick pertama rebalance dari nol dengan tag monoton', async () => {
    const { bot, config } = await makeBot({ nowMs: SPLIT1_EVENING });
    const first = await bot.tick();
    assert.equal(first.action, 'traded');
    assert.ok(first.ordersPlaced >= 2);
    assert.equal(first.fills, first.ordersPlaced);

    const { state } = await loadState(config.statePath);
    const tags = state.history
      .filter((h) => h.event === 'order')
      .map((h) => h.clientOrderId);
    assert.deepEqual(tags, tags.map((_, i) => `mf1.adfb00e3.${i + 1}`));
    assert.equal(state.nextOrderN, tags.length + 1);
    assert.equal(state.pending.length, 0);
    assert.ok(state.totalFills >= 2);
    assert.ok(Object.values(state.fillsBySplit)[0] >= 2);

    const second = await bot.tick();
    const after = (await loadState(config.statePath)).state;
    const tagsAfter = after.history
      .filter((h) => h.event === 'order')
      .map((h) => h.clientOrderId);
    // Nomor tidak pernah dipakai ulang antar tick.
    assert.equal(new Set(tagsAfter).size, tagsAfter.length);
    assert.ok(second.ordersPlaced >= 0);
  });

  test('dry-run tidak memanggil helper sama sekali', async () => {
    let helperCalls = 0;
    const client = new PredictedClient({
      env: {},
      runner: async () => { helperCalls += 1; throw new Error('helper terpanggil'); },
    });
    const { bot } = await makeBot({ nowMs: SPLIT1_EVENING, client });
    const summary = await bot.tick();
    assert.equal(summary.action, 'traded');
    assert.equal(helperCalls, 0);
    assert.ok(client.simulatedSummary().total > 0);
  });

  test('pace menambah order kecil di akhir split saat defisit', async () => {
    const { bot, config } = await makeBot({ nowMs: SPLIT2_LATE });
    const summary = await bot.tick();
    const { state } = await loadState(config.statePath);
    const paceOrders = state.history.filter((h) => h.reason === 'pace');
    assert.ok(paceOrders.length >= 1, 'harus ada order pace');
    assert.ok(summary.fills >= 5, `fills split akhir harus >=5, dapat ${summary.fills}`);
    assert.ok(paceOrders.every((h) => h.notionalUsd <= 400));
  });

  test('feed gagal memakai harga terakhir state', async () => {
    const { bot, config } = await makeBot({ nowMs: SPLIT1_EVENING });
    await bot.tick();
    bot.fetchImpl = async () => { throw new Error('jaringan mati'); };
    const summary = await bot.tick();
    assert.ok(['traded', 'hold'].includes(summary.action));
    const { state } = await loadState(config.statePath);
    assert.equal(state.lastPrices['BTC-USD'], PRICES['BTC-USD']);
  });

  test('feed gagal tanpa harga state = nol order', async () => {
    const { bot } = await makeBot({
      nowMs: SPLIT1_EVENING,
      fetchImpl: async () => { throw new Error('jaringan mati'); },
    });
    const summary = await bot.tick();
    assert.equal(summary.action, 'no-prices');
    assert.equal(summary.ordersPlaced, 0);
  });
});

describe('kill switch dan journal', () => {
  test('file KILL menghentikan order', async () => {
    const { bot, config } = await makeBot({ nowMs: SPLIT1_EVENING });
    await writeFile(config.killPath, 'stop\n');
    const summary = await bot.tick();
    assert.equal(summary.action, 'killed');
    assert.equal(summary.ordersPlaced, 0);
    const { state } = await loadState(config.statePath);
    assert.equal(state.placedOrders, 0);
  });

  test('PREDICTED_KILL=1 menghentikan order', async () => {
    const { bot } = await makeBot({
      nowMs: SPLIT1_EVENING,
      env: { PREDICTED_KILL: '1' },
    });
    assert.equal((await bot.tick()).action, 'killed');
  });

  test('pending belum ack memblokir dan tidak dikirim ulang', async () => {
    const { bot, config } = await makeBot({ nowMs: SPLIT1_EVENING });
    const state = defaultState(SPLIT1_EVENING);
    state.nextOrderN = 2;
    state.placedOrders = 1;
    state.pending.push({
      clientOrderId: 'mf1.adfb00e3.1',
      symbol: 'BTC-USD',
      side: 'buy',
      reason: 'rebalance',
      notionalUsd: 4000,
      journaledAt: new Date(SPLIT1_EVENING).toISOString(),
      payload: { symbol: 'BTC-USD', side: 'buy', type: 'market', notional: 4000 },
    });
    await saveState(config.statePath, state, SPLIT1_EVENING);
    const summary = await bot.tick();
    assert.equal(summary.action, 'pending-blocked');
    assert.equal(summary.ordersPlaced, 0);
    const after = (await loadState(config.statePath)).state;
    assert.equal(after.pending.length, 1);
    assert.equal(after.nextOrderN, 2);
    assert.equal(after.placedOrders, 1);
  });

  test('pending yang terkonfirmasi filled di venue dicatat fill-nya', async () => {
    const client = new PredictedClient({ env: {} });
    await client.placeOrder({
      symbol: 'BTC-USD', side: 'buy', type: 'market',
      notional: 4000, clientOrderId: 'mf1.adfb00e3.1',
    });
    const { bot, config } = await makeBot({ nowMs: SPLIT1_EVENING, client });
    const state = defaultState(SPLIT1_EVENING);
    state.nextOrderN = 2;
    state.placedOrders = 1;
    state.pending.push({
      clientOrderId: 'mf1.adfb00e3.1',
      symbol: 'BTC-USD',
      side: 'buy',
      reason: 'rebalance',
      notionalUsd: 4000,
      journaledAt: new Date(SPLIT1_EVENING).toISOString(),
      payload: { symbol: 'BTC-USD', side: 'buy', type: 'market', notional: 4000 },
    });
    await saveState(config.statePath, state, SPLIT1_EVENING);
    const summary = await bot.tick();
    assert.notEqual(summary.action, 'pending-blocked');
    const after = (await loadState(config.statePath)).state;
    assert.equal(after.pending.length, 0);
    assert.ok(after.totalFills >= 1);
  });
});

describe('state korup', () => {
  test('JSON rusak -> tombstone + berhenti, nextOrderN tidak reset', async () => {
    const { bot, config } = await makeBot({ nowMs: SPLIT1_EVENING });
    await writeFile(config.statePath, '{"nextOrderN": 17, "pending": [rusak');
    await assert.rejects(() => bot.tick(), /korup/);
    const tombstone = JSON.parse(await readFile(config.statePath, 'utf8'));
    assert.equal(tombstone.recoveredFromCorrupt, true);
    assert.equal(tombstone.nextOrderN, 17);
    // Run berikut tetap menolak (tombstone persisten).
    await assert.rejects(() => bot.tick(), /tombstone/);
  });

  test('state tipe rusak juga korup, bukan reset diam-diam', async () => {
    const { bot, config } = await makeBot({ nowMs: SPLIT1_EVENING });
    const bad = defaultState(SPLIT1_EVENING);
    bad.nextOrderN = 'tujuh';
    await writeFile(config.statePath, JSON.stringify(bad));
    await assert.rejects(() => bot.tick(), /korup/);
  });
});

describe('CLI dan simulasi', () => {
  test('parse argumen bot', () => {
    assert.deepEqual(parseBotArgs(['--once', '--dry-run']), {
      once: true, dryRun: true, simulate: false,
    });
    assert.throws(() => parseBotArgs(['--ngawur']), /tidak dikenal/);
  });

  test('simulasi 24 jam mencapai gerbang fills dua split', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'predicted-sim-test-'));
    const config = loadConfig({}, {
      workDir: dir,
      statePath: join(dir, 'state.json'),
      killPath: join(dir, 'KILL'),
      lockPath: join(dir, 'bot.lock'),
    });
    const report = await simulate({
      config,
      logger: { log: () => {}, warn: () => {} },
    });
    const splitFills = Object.values(report.fillsBySplit);
    assert.equal(splitFills.length, 2);
    assert.ok(splitFills.every((fills) => fills >= 5), JSON.stringify(report));
    assert.ok(report.fills >= 10);
    const turnover = Object.values(report.turnoverByDay)
      .reduce((sum, value) => sum + value, 0);
    assert.ok(turnover <= 100_000 * 0.8, `turnover simulasi ${turnover}`);
  });
});
