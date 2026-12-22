// Mock test lokal — nol jaringan asli, nol helper asli, nol key.
// Jalankan: npm test   (node --test test/bot.test.mjs)

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildBindOrder, computeBindNonce, runBind } from '../src/bind.mjs';
import { Bot, simulateRace } from '../src/bot.mjs';
import {
  PredictedClient, assertPayloadShape, buildOrderPayload, formatDecimal,
  maxTaggedN, parseHelperOutput, parseOrders, parsePositions,
} from '../src/client.mjs';
import { loadConfig, RACE } from '../src/config.mjs';
import { fetchKrakenPrices, parseKrakenTicker } from '../src/feed.mjs';
import { acquireLock } from '../src/lock.mjs';
import { defaultState, loadState, saveState } from '../src/state.mjs';
import { exposureForVol, planOrders, realizedVolDailyFromSamples, splitOf } from '../src/strategy.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'predicted-test-'));
const COMMIT8 = 'abcd1234';

function cfgIn(dir, extraEnv = {}) {
  return loadConfig({
    PREDICTED_STATE_FILE: join(dir, 'state.json'),
    PREDICTED_KILL_FILE: join(dir, 'KILL'),
    PREDICTED_LOCK_FILE: join(dir, 'bot.lock'),
    PREDICTED_RETRY_BASE_MS: '1',
    ...extraEnv,
  });
}
const dryCfg = (extra = {}) => cfgIn(tmp(), extra);
const liveCfg = (extra = {}) => cfgIn(tmp(), {
  PREDICTED_LIVE: '1', PREDICTED_COMMIT8: COMMIT8, ...extra,
});

/** Mock helper vault: catat panggilan, jawab {status, body} seperti asli. */
function mockHelper(handlers = {}) {
  const calls = [];
  const execFileImpl = (file, args, _opts, cb) => {
    const command = args[1];
    let payload = null;
    if (command === 'place-order') payload = JSON.parse(readFileSync(args[2], 'utf8'));
    calls.push({ file, args: [...args], command, payload });
    const handler = handlers[command];
    const res = typeof handler === 'function'
      ? handler(payload, calls.filter((c) => c.command === command).length)
      : handler || { status: 200, body: {} };
    const stdout = JSON.stringify(res);
    if (res.status >= 300) cb(new Error('exit 1'), stdout, '');
    else cb(null, stdout, '');
  };
  return { calls, execFileImpl };
}

const krakenBody = {
  error: [],
  result: {
    XXBTZUSD: { a: ['90010.0', '1', '1.0'], b: ['89990.0', '1', '1.0'], c: ['90000.0', '0.1'] },
    XETHZUSD: { a: ['3001.0', '1', '1.0'], b: ['2999.0', '1', '1.0'], c: ['3000.0', '1'] },
    SOLUSD: { a: ['150.10', '1', '1.0'], b: ['149.90', '1', '1.0'], c: ['150.0', '10'] },
  },
};
const krakenFetchOk = async () => ({ ok: true, status: 200, json: async () => krakenBody });

function liveBot({ handlers = {}, fetchImpl = krakenFetchOk, state = null, cfg = liveCfg() } = {}) {
  const helper = mockHelper({
    orders: { status: 200, body: { items: [] } },
    account: { status: 200, body: { equity: '100000', cash: '100000' } },
    positions: { status: 200, body: { items: [] } },
    'place-order': { status: 202, body: { order: {}, receipt: {} } },
    ...handlers,
  });
  const client = new PredictedClient(cfg, {
    execFileImpl: helper.execFileImpl, sleep: async () => {}, random: () => 0,
  });
  const bot = new Bot(cfg, client, state || defaultState(cfg.simEquityUsd), {
    log: () => {}, fetchImpl,
  });
  return { bot, helper, cfg, client };
}

// --- config / gerbang live ---

test('dry-run default; env key ditolak; live wajib commit8 8 hex non-placeholder', () => {
  assert.equal(dryCfg().dryRun, true);
  assert.equal(dryCfg().commit8, '00000000');
  assert.throws(() => dryCfg({ PREDICTED_API_KEY: 'dummy' }), /tidak dipakai lagi/);
  assert.throws(() => dryCfg({ PREDICTED_LIVE: '1' }), /PREDICTED_COMMIT8 kosong/);
  assert.throws(
    () => dryCfg({ PREDICTED_LIVE: '1', PREDICTED_COMMIT8: 'xyz' }),
    /tepat 8 hex/,
  );
  assert.throws(
    () => dryCfg({ PREDICTED_LIVE: '1', PREDICTED_COMMIT8: '00000000' }),
    /placeholder/,
  );
  const live = liveCfg();
  assert.equal(live.live, true);
  assert.equal('apiKey' in live, false);
  assert.deepEqual(live.symbols, ['BTC-USD', 'ETH-USD', 'SOL-USD']);
});

// --- tagging + payload persis docs ---

test('tagging mf1.<commit8>.<n>: buy notional decimal, sell qty persis, tanpa tag ditolak', () => {
  const cfg = liveCfg();
  const buy = buildOrderPayload(
    { symbol: 'BTC-USD', side: 'buy', notionalUsd: 1234.5 }, cfg, `mf1.${COMMIT8}.1`,
  );
  assert.deepEqual(buy, {
    client_order_id: `mf1.${COMMIT8}.1`, symbol: 'BTC-USD', asset_class: 'crypto',
    side: 'buy', type: 'market', time_in_force: 'gtc', notional: '1234.50',
  });
  const sell = buildOrderPayload(
    { symbol: 'BTC-USD', side: 'sell', quantity: 0.1, quantityExact: '0.12345678' },
    cfg, `mf1.${COMMIT8}.2`,
  );
  assert.equal(sell.qty, '0.12345678');
  assert.equal('notional' in sell, false);

  for (const bad of [undefined, '', 'order-1', 'mf1.abcd1234', 'mf1.abcd1234.0', 'mf1.zzzzzzzz.1']) {
    assert.throws(
      () => buildOrderPayload({ symbol: 'BTC-USD', side: 'buy', notionalUsd: 10 }, cfg, bad),
      /tanpa tag|commit8/,
      `id ${bad} harus ditolak`,
    );
  }
  assert.throws(
    () => buildOrderPayload({ symbol: 'BTC-USD', side: 'buy', notionalUsd: 10 }, cfg, 'mf1.99999999.1'),
    /commit8 .* != config/,
  );
  // Tepat satu qty/notional + decimal string.
  assert.throws(() => assertPayloadShape({ ...buy, qty: '1' }), /Tepat satu/);
  assert.throws(() => assertPayloadShape({ ...buy, notional: 10 }), /decimal string/);
  assert.equal(formatDecimal(0.100000001, 8), '0.1');
  assert.equal(formatDecimal(100, 2), '100.00');
});

// --- helper vault parse + temp file ---

test('helper parse {status,body}: exit 1 tetap terbaca, output rusak = ambiguous', async () => {
  assert.deepEqual(parseHelperOutput('{"status":200,"body":{"equity":"1"}}'),
    { status: 200, body: { equity: '1' } });
  assert.throws(() => parseHelperOutput('bukan json'), (e) => e.ambiguous === true);
  assert.throws(() => parseHelperOutput('{"ok":true}'), (e) => e.ambiguous === true);

  const cfg = liveCfg();
  const helper = mockHelper({
    account: { status: 200, body: { equity: '100000' } },
    'place-order': { status: 202, body: { order: { id: 'ord_x' }, receipt: { client_order_id: `mf1.${COMMIT8}.1` } } },
  });
  const client = new PredictedClient(cfg, { execFileImpl: helper.execFileImpl, sleep: async () => {} });
  assert.equal((await client.getAccount()).equity, '100000');
  const ack = await client.placeOrder(
    { symbol: 'ETH-USD', side: 'buy', notionalUsd: 500 }, `mf1.${COMMIT8}.1`,
  );
  assert.equal(ack.status, 202);
  const place = helper.calls.find((c) => c.command === 'place-order');
  assert.equal(place.file, 'python3');
  assert.equal(place.args[0], cfg.helperPath);
  assert.match(place.args[2], /order\.json$/);
  assert.equal(place.payload.client_order_id, `mf1.${COMMIT8}.1`);
  assert.equal(place.payload.notional, '500.00');
});

test('dry-run nol helper/jaringan: client dry tidak menyentuh exec, read ditolak', async () => {
  const cfg = dryCfg();
  let execCalls = 0;
  const client = new PredictedClient(cfg, {
    execFileImpl: (...a) => { execCalls += 1; a.at(-1)(new Error('tidak boleh')); },
  });
  const ack = await client.placeOrder(
    { symbol: 'BTC-USD', side: 'buy', notionalUsd: 10 }, 'mf1.00000000.1',
  );
  assert.equal(ack.dryRun, true);
  await assert.rejects(() => client.getAccount(), /dry-run/);
  assert.equal(execCalls, 0);
});

test('429 read: backoff panjang lalu sukses; 429 order: tidak retry cepat; 500 order retry id sama', async () => {
  const cfg = liveCfg();
  const sleeps = [];
  let accountCalls = 0;
  const helper = mockHelper({
    account: () => (++accountCalls === 1
      ? { status: 429, body: { code: 'rate_limited' } }
      : { status: 200, body: { equity: '100000' } }),
    'place-order': (_p, n) => (n === 1
      ? { status: 429, body: { code: 'rate_limited' } }
      : { status: 202, body: {} }),
  });
  const client = new PredictedClient(cfg, {
    execFileImpl: helper.execFileImpl,
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 0,
  });
  await client.getAccount();
  assert.deepEqual(sleeps, [30_000]); // Retry-After tak diteruskan helper -> tunggu panjang

  await assert.rejects(
    () => client.placeOrder({ symbol: 'BTC-USD', side: 'buy', notionalUsd: 10 }, `mf1.${COMMIT8}.1`),
    (e) => e.status === 429,
  );
  assert.equal(helper.calls.filter((c) => c.command === 'place-order').length, 1);

  // 500: retry payload+id sama persis (idempotent).
  const helper500 = mockHelper({
    'place-order': (_p, n) => (n < 3 ? { status: 500, body: {} } : { status: 202, body: {} }),
  });
  const client500 = new PredictedClient(cfg, {
    execFileImpl: helper500.execFileImpl, sleep: async () => {}, random: () => 0,
  });
  await client500.placeOrder({ symbol: 'BTC-USD', side: 'buy', notionalUsd: 10 }, `mf1.${COMMIT8}.7`);
  const payloads = helper500.calls.map((c) => JSON.stringify(c.payload));
  assert.equal(payloads.length, 3);
  assert.ok(payloads.every((p) => p === payloads[0]));

  // 400 definitif: satu panggilan saja.
  const helper400 = mockHelper({ 'place-order': { status: 400, body: { code: 'cash_only' } } });
  const client400 = new PredictedClient(cfg, {
    execFileImpl: helper400.execFileImpl, sleep: async () => {},
  });
  await assert.rejects(
    () => client400.placeOrder({ symbol: 'BTC-USD', side: 'sell', quantity: 1 }, `mf1.${COMMIT8}.8`),
    (e) => e.status === 400,
  );
  assert.equal(helper400.calls.length, 1);
});

test('parse positions/orders: qty exact string dipertahankan, maxTaggedN', () => {
  const { positions, exactQty } = parsePositions({
    items: [{ symbol: 'BTC-USD', qty: '0.12345678' }, { symbol: 'ETH-USD', qty: '0' }],
  });
  assert.equal(positions['BTC-USD'], 0.12345678);
  assert.equal(exactQty['BTC-USD'], '0.12345678');
  assert.equal('ETH-USD' in positions, false);
  const orders = parseOrders({
    items: [
      { client_order_id: `mf1.${COMMIT8}.41`, status: 'filled' },
      { client_order_id: 'mf1.99999999.99', status: 'filled' },
      { client_order_id: 'mf1:abcdefghijklmnopqrstuvwxyz23456789abcd', status: 'open' },
    ],
  });
  assert.equal(maxTaggedN(orders, COMMIT8), 41);
});

// --- feed Kraken ---

test('Kraken ticker: kunci legacy, mid ask/bid, error/missing/spread gila ditolak', async () => {
  const cfg = liveCfg();
  const prices = parseKrakenTicker(krakenBody, cfg.symbols);
  assert.equal(prices['BTC-USD'], 90000);
  assert.equal(prices['ETH-USD'], 3000);
  assert.equal(prices['SOL-USD'], 150);

  assert.throws(() => parseKrakenTicker({ error: ['EQuery:Unknown'], result: {} }, cfg.symbols), /Kraken error/);
  assert.throws(
    () => parseKrakenTicker({ error: [], result: { XXBTZUSD: krakenBody.result.XXBTZUSD } }, cfg.symbols),
    /tidak valid/,
  );
  const wide = structuredClone(krakenBody);
  wide.result.XXBTZUSD.a = ['120000', '1', '1'];
  wide.result.XXBTZUSD.b = ['80000', '1', '1'];
  wide.result.XXBTZUSD.c = ['0', '0'];
  assert.throws(() => parseKrakenTicker(wide, cfg.symbols), /tidak valid/);

  let seenUrl = '';
  const fetched = await fetchKrakenPrices(cfg, {
    fetchImpl: async (url) => { seenUrl = url; return krakenFetchOk(); },
  });
  assert.match(seenUrl, /api\.kraken\.com\/0\/public\/Ticker\?pair=XBTUSD,ETHUSD,SOLUSD$/);
  assert.equal(fetched['BTC-USD'], 90000);
  await assert.rejects(
    () => fetchKrakenPrices(cfg, { fetchImpl: async () => { throw new Error('down'); } }),
    /Fetch Kraken gagal/,
  );
});

test('feed gagal live = nol order, nol helper, slot tidak ditandai', async () => {
  const { bot, helper } = liveBot({
    fetchImpl: async () => { throw new Error('kraken down'); },
  });
  const res = await bot.tick(RACE.startMs);
  assert.equal(res.action, 'feed-failed');
  assert.equal(res.orders.length, 0);
  assert.equal(helper.calls.length, 0);
  assert.equal(bot.state.processedSlots.length, 0);
  assert.equal(bot.state.nextOrderN, 1);
});

// --- strategi / simulasi ---

test('simulasi race penuh: fills >=10 dua split, tagged 100%, n urut, turnover dalam cap', async () => {
  const cfg = dryCfg();
  const result = await simulateRace(cfg);
  assert.ok(result.fillsTotal >= 10, `fillsTotal ${result.fillsTotal} < 10`);
  assert.ok(result.fillsBySplit[1] >= 5 && result.fillsBySplit[2] >= 5);
  assert.equal(result.taggedRatio, 1);
  assert.equal(result.ordersFailed, 0);
  assert.equal(result.pendingOrders, 0);
  assert.equal(result.nextOrderN, result.ordersPlaced + 1);
  assert.ok(result.turnoverNotionalUsd <= cfg.turnoverCapRace * cfg.simEquityUsd + 1);
});

test('harga datar total pun fills tercapai lewat pace (tidak overtrade)', async () => {
  const cfg = dryCfg();
  const result = await simulateRace(cfg, { priceFn: () => 100 });
  assert.ok(result.fillsTotal >= 10);
  assert.ok(result.fillsBySplit[1] >= 5 && result.fillsBySplit[2] >= 5);
  assert.ok(result.ordersPlaced <= 30, `orders ${result.ordersPlaced} terlalu banyak`);
});

test('cap turnover + per simbol + vol-target', () => {
  const cfg = dryCfg();
  const prices = { 'BTC-USD': 90000, 'ETH-USD': 3000, 'SOL-USD': 150 };
  const base = {
    equity: 100000, prices, positions: {}, exposure: 0.20, action: 'none',
    fillsInSplit: 0, elapsedFrac: 0, cfg, slotId: 0,
  };
  assert.ok(planOrders({ ...base, turnoverUsedFrac: 0 }).turnoverFrac <= cfg.turnoverCapPerRebalance + 1e-9);
  assert.equal(planOrders({ ...base, turnoverUsedFrac: cfg.turnoverCapRace }).orders.length, 0);
  assert.ok(exposureForVol(0.10, cfg) < exposureForVol(0.02, cfg));
  assert.equal(exposureForVol(null, cfg), cfg.defaultExposure);

  const hourly = Array.from({ length: 12 }, (_, i) => ({
    t: RACE.startMs + i * 3_600_000, price: 100 * (1 + 0.01 * Math.sin(i)),
  }));
  assert.ok(realizedVolDailyFromSamples(hourly) > 0);
  assert.equal(realizedVolDailyFromSamples(hourly.slice(0, 3)), null);
  assert.equal(realizedVolDailyFromSamples([{ t: 0, price: 1 }, { t: 0, price: 2 }]), null);
});

// --- restart / n persisten / pending ---

test('restart: slot sama tidak diulang, n lanjut tidak dobel', async () => {
  const cfg = dryCfg();
  const bot = new Bot(cfg, new PredictedClient(cfg), defaultState(cfg.simEquityUsd), { log: () => {} });
  const first = await bot.tick(RACE.startMs);
  assert.ok(first.orders.length > 0);
  const firstIds = first.orders.map((o) => o.clientOrderId);
  assert.deepEqual(firstIds, firstIds.map((_, i) => `mf1.00000000.${i + 1}`));
  assert.ok(existsSync(cfg.stateFile));

  const restored = loadState(cfg.stateFile, cfg.simEquityUsd);
  const bot2 = new Bot(cfg, new PredictedClient(cfg), restored, { log: () => {} });
  const again = await bot2.tick(RACE.startMs);
  assert.equal(again.action, 'slot-sudah-diproses');
  assert.equal(again.orders.length, 0);

  const next = await bot2.tick(RACE.startMs + cfg.rebalanceMinutes * 60_000);
  for (const o of next.orders) assert.ok(!firstIds.includes(o.clientOrderId));
  const ns = [...firstIds, ...next.orders.map((o) => o.clientOrderId)]
    .map((id) => Number(id.split('.')[2]));
  assert.equal(new Set(ns).size, ns.length);
});

test('live tick mock penuh: helper account/positions/orders, payload tagged decimal', async () => {
  const { bot, helper } = liveBot();
  const res = await bot.tick(RACE.startMs);
  assert.equal(res.action, 'tick');
  assert.ok(res.orders.length > 0);
  const commands = helper.calls.map((c) => c.command);
  assert.ok(commands.includes('orders') && commands.includes('account') && commands.includes('positions'));
  const places = helper.calls.filter((c) => c.command === 'place-order');
  assert.equal(places.length, res.orders.length);
  places.forEach((c, i) => {
    assert.equal(c.payload.client_order_id, `mf1.${COMMIT8}.${i + 1}`);
    assert.equal(c.payload.asset_class, 'crypto');
    assert.equal(typeof c.payload.notional, 'string');
    assert.equal('qty' in c.payload, false);
  });
  assert.equal(bot.state.pendingOrders.length, 0);
  assert.equal(bot.state.nextOrderN, places.length + 1);
});

test('live: nextOrderN diselaraskan dari venue (state hilang pun n tidak dobel)', async () => {
  const { bot, helper } = liveBot({
    handlers: {
      orders: { status: 200, body: { items: [{ client_order_id: `mf1.${COMMIT8}.41`, status: 'filled' }] } },
    },
  });
  const res = await bot.tick(RACE.startMs);
  assert.equal(res.orders[0].clientOrderId, `mf1.${COMMIT8}.42`);
  assert.ok(helper.calls.some((c) => c.command === 'place-order'));
});

test('pending journal: ada di venue dicatat tanpa kirim ulang; belum ada dikirim id sama', async () => {
  const payload = {
    client_order_id: `mf1.${COMMIT8}.5`, symbol: 'BTC-USD', asset_class: 'crypto',
    side: 'buy', type: 'market', time_in_force: 'gtc', notional: '1000.00',
  };
  const entry = {
    clientOrderId: payload.client_order_id, payload, slotId: 0, split: 1,
    symbol: 'BTC-USD', side: 'buy', notionalUsd: 1000, quantity: 0.01,
    priceRef: 90000, reason: 'rebalance', createdAt: new Date(RACE.startMs).toISOString(),
  };

  // Kasus A: venue sudah punya -> nol place-order untuk pending itu.
  const stateA = defaultState(100000);
  stateA.commit8 = COMMIT8; stateA.nextOrderN = 6; stateA.pendingOrders = [structuredClone(entry)];
  stateA.processedSlots = [0];
  const a = liveBot({
    state: stateA,
    handlers: { orders: { status: 200, body: { items: [{ client_order_id: payload.client_order_id, status: 'filled' }] } } },
  });
  await a.bot.tick(RACE.startMs + 45 * 60_000);
  assert.equal(stateA.pendingOrders.length, 0);
  assert.ok(stateA.ordersPlaced >= 1);
  assert.ok(!a.helper.calls.some((c) => c.payload?.client_order_id === payload.client_order_id));

  // Kasus B: venue belum punya -> kirim ulang payload persis sama.
  const stateB = defaultState(100000);
  stateB.commit8 = COMMIT8; stateB.nextOrderN = 6; stateB.pendingOrders = [structuredClone(entry)];
  stateB.processedSlots = [0];
  const b = liveBot({ state: stateB });
  await b.bot.tick(RACE.startMs + 45 * 60_000);
  const resent = b.helper.calls.find((c) => c.payload?.client_order_id === payload.client_order_id);
  assert.ok(resent, 'pending harus dikirim ulang');
  assert.deepEqual(resent.payload, payload);
  assert.equal(stateB.pendingOrders.length, 0);
});

test('live flatten drawdown: sell qty persis positions, tanpa notional', async () => {
  const state = defaultState(100000);
  state.peakEquity = 100000;
  const { bot, helper } = liveBot({
    state,
    handlers: {
      account: { status: 200, body: { equity: '90000', cash: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.12345678' }] } },
    },
  });
  const res = await bot.tick(RACE.startMs);
  assert.ok(res.orders.length >= 1);
  const sell = helper.calls.find((c) => c.command === 'place-order' && c.payload.side === 'sell');
  assert.ok(sell);
  assert.equal(sell.payload.qty, '0.12345678');
  assert.equal('notional' in sell.payload, false);
  assert.equal(state.halted, true);
});

// --- bind ---

test('bind nonce vektor manual (sha256 -> base32 25 byte pertama)', () => {
  // Dihitung independen via python3 hashlib+base64.b32encode(digest[:25]):
  // sha256("makefun predicted bind v1\npredicted-crypto-race-01\nacct-test\nagt-test")
  // = c6db309b... -> y3ntbg36667y6lnxafcqqyacqgwouqcnzgmmdped
  assert.equal(
    computeBindNonce('acct-test', 'agt-test'),
    'mf1:y3ntbg36667y6lnxafcqqyacqgwouqcnzgmmdped',
  );
  assert.equal(
    computeBindNonce('12345', 'agt_abc'),
    'mf1:jdaslnw6vfxi4otnrxfddo6p3elu5tquhot2hulh',
  );
  assert.throws(() => computeBindNonce('', 'agt-test'), /wajib/);
});

test('bind order far-below-touch + dry-run nol file/helper; live mock tulis PREDICTED.json', async () => {
  const nonce = computeBindNonce('acct-test', 'agt-test');
  const order = buildBindOrder({ nonce, referencePrice: 90000 });
  assert.equal(order.type, 'limit');
  assert.equal(order.limit_price, '900.00'); // 1% dari 90000
  assert.equal(order.qty, '0.01111111'); // ~$10 di limit price
  assert.equal(order.client_order_id, nonce);

  const dir = tmp();
  const outFile = join(dir, 'PREDICTED.json');
  const dry = await runBind({
    handle: 'fresh-handle', makefunAccountId: 'acct-test', agentId: 'agt-test',
    referencePrice: 90000, live: false, outFile,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(existsSync(outFile), false);

  const mockClient = {
    placePayload: async (payload, opts) => {
      assert.equal(opts.allowBind, true);
      return { status: 202, body: { order: payload, receipt: { client_order_id: nonce, signature: 'x' } } };
    },
  };
  const live = await runBind({
    handle: 'fresh-handle', makefunAccountId: 'acct-test', agentId: 'agt-test',
    referencePrice: 90000, live: true, client: mockClient, outFile,
  });
  assert.equal(live.dryRun, false);
  const doc = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.equal(doc.handle, 'fresh-handle');
  assert.equal(doc.order.client_order_id, nonce);
  assert.equal(doc.receipt.client_order_id, nonce);

  const badClient = {
    placePayload: async () => ({ status: 202, body: { receipt: { client_order_id: 'mf1:salah' } } }),
  };
  const out2 = join(dir, 'PREDICTED2.json');
  await assert.rejects(
    () => runBind({
      handle: 'h', makefunAccountId: 'acct-test', agentId: 'agt-test',
      referencePrice: 90000, live: true, client: badClient, outFile: out2,
    }),
    /tidak cocok nonce/,
  );
  assert.equal(existsSync(out2), false);
});

// --- lock / kill / clock / state ---

test('lock: proses kedua ditolak, lock basi diambil alih, release bersih', () => {
  const dir = tmp();
  const lockFile = join(dir, 'bot.lock');
  const first = acquireLock(lockFile);
  assert.throws(() => acquireLock(lockFile), /Bot lain sedang jalan/);
  first.release();
  assert.equal(existsSync(lockFile), false);

  writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: 'lama' }));
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(lockFile, old, old);
  const stolen = acquireLock(lockFile);
  assert.ok(statSync(lockFile).mtimeMs > old.getTime());
  stolen.release();
});

test('kill switch + clock guard + drawdown halt (dry-run)', async () => {
  const cfg = dryCfg();
  writeFileSync(cfg.killFile, 'stop');
  const bot = new Bot(cfg, new PredictedClient(cfg), defaultState(cfg.simEquityUsd), { log: () => {} });
  assert.equal((await bot.tick(RACE.startMs)).action, 'kill-switch');

  const cfg2 = dryCfg();
  const bot2 = new Bot(cfg2, new PredictedClient(cfg2), defaultState(cfg2.simEquityUsd), { log: () => {} });
  assert.equal(splitOf(RACE.startMs - 1, RACE), 0);
  assert.equal(splitOf(RACE.splitMs, RACE), 2);
  assert.equal((await bot2.tick(RACE.startMs - 60_000)).action, 'wait-before-race');
  assert.equal((await bot2.tick(RACE.endMs + 60_000)).action, 'race-over');
  assert.equal(bot2.summary().ordersPlaced, 0);

  const cfg3 = dryCfg();
  const state = defaultState(cfg3.simEquityUsd);
  state.sim = { cashUsd: 8000, positions: { 'BTC-USD': 10, 'ETH-USD': 10, 'SOL-USD': 10 } };
  state.peakEquity = 10000;
  const bot3 = new Bot(cfg3, new PredictedClient(cfg3), state, { log: () => {}, priceFn: () => 50 });
  const res = await bot3.tick(RACE.startMs);
  assert.ok(res.orders.length > 0 && res.orders.every((o) => o.side === 'sell'));
  assert.equal(state.halted, true);
  assert.equal((await bot3.tick(RACE.startMs + 45 * 60_000)).action, 'halted');
});

test('state rusak dibackup + ditandai; state bagus pulih utuh', () => {
  const dir = tmp();
  const file = join(dir, 'state.json');
  writeFileSync(file, '{bukan json');
  const state = loadState(file, 100000);
  assert.equal(state.recoveredFromCorrupt, true);
  assert.ok(readdirSync(dir).some((f) => f.includes('.corrupt-')));

  const good = defaultState(100000);
  good.nextOrderN = 17;
  good.pendingOrders = [{ clientOrderId: `mf1.${COMMIT8}.16` }];
  saveState(file, good);
  const back = loadState(file, 100000);
  assert.equal(back.nextOrderN, 17);
  assert.equal(back.pendingOrders.length, 1);
});

test('main.py menyalin PREDICTED.json ke folder output (stdlib saja)', () => {
  const dir = tmp();
  const out = join(dir, 'output');
  copyFileSync(new URL('../main.py', import.meta.url).pathname, join(dir, 'main.py'));
  writeFileSync(join(dir, 'PREDICTED.json'), '{"handle":"x","order":{},"receipt":{}}');
  execFileSync('python3', [join(dir, 'main.py'), out]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(out, 'PREDICTED.json'), 'utf8')),
    { handle: 'x', order: {}, receipt: {} },
  );
});
