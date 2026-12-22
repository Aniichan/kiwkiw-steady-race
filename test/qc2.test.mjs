// Regresi QC-ULANG ronde 3 (R1-R6) — assert perilaku BENAR sesudah fix.
// Jalankan: node --test test/qc2.test.mjs
// Mock/temp saja: nol jaringan, nol helper asli, nol order, nol key.
// Test lama (bot.test.mjs + qc.test.mjs) tidak diubah/dilemahkan.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { computeBindNonce, runBind } from '../src/bind.mjs';
import { Bot } from '../src/bot.mjs';
import { PredictedClient, parseOrdersPage } from '../src/client.mjs';
import { loadConfig, RACE } from '../src/config.mjs';
import { defaultState, loadState } from '../src/state.mjs';
import { planOrders } from '../src/strategy.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'predicted-qc2-'));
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
function liveBot({ handlers = {}, fetchImpl = fetchOk, state = null, cfg = liveCfg(), logs = null } = {}) {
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
  const bot = new Bot(cfg, client, state || defaultState(100000), {
    log: logs ? (...a) => logs.push(a.join(' ')) : () => {}, fetchImpl,
  });
  return { bot, helper, cfg };
}
const buyEntry = (id = `mf1.${C8}.5`, extra = {}) => ({
  clientOrderId: id,
  payload: {
    client_order_id: id, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
    type: 'market', time_in_force: 'gtc', notional: '1000.00',
  },
  slotId: 0, split: 1, symbol: 'BTC-USD', side: 'buy', notionalUsd: 1000,
  quantity: 0.01111111, priceRef: 90000, reason: 'rebalance',
  createdAt: new Date(RACE.startMs).toISOString(),
  ...extra,
});
const flattenEntry = (id = `mf1.${C8}.6`) => ({
  clientOrderId: id,
  payload: {
    client_order_id: id, symbol: 'BTC-USD', asset_class: 'crypto', side: 'sell',
    type: 'market', time_in_force: 'gtc', qty: '0.1',
  },
  slotId: 0, split: 1, symbol: 'BTC-USD', side: 'sell', notionalUsd: 9000,
  quantity: 0.1, priceRef: 90000, reason: 'flatten-drawdown-stop',
  createdAt: new Date(RACE.startMs).toISOString(),
});
const places = (helper) => helper.calls.filter((c) => c.command === 'place-order');

// --- R1: tombstone persisten, live ditolak selamanya sampai reset operator ---

test('R1 state corrupt: tombstone persisten, load kedua tetap corrupt, reset operator eksplisit', () => {
  const dir = tmp(); const file = join(dir, 'state.json');
  writeFileSync(file, '{bukan json');
  const s1 = loadState(file, 100000);
  assert.equal(s1.recoveredFromCorrupt, true);
  assert.ok(existsSync(file), 'tombstone state.json wajib ada sesudah load corrupt');
  const tomb = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(tomb.recoveredFromCorrupt, true);
  assert.ok(readdirSync(dir).some((f) => f.includes('.corrupt-')), 'backup korup dipertahankan');

  // Cron berikut: BUKAN fresh diam-diam.
  const s2 = loadState(file, 100000);
  assert.equal(s2.recoveredFromCorrupt, true, 'load kedua wajib tetap menolak live');
  const s3 = loadState(file, 100000);
  assert.equal(s3.recoveredFromCorrupt, true, 'load ketiga pun tetap corrupt');

  // Reset eksplisit operator: hapus tombstone manual sesudah cek venue.
  rmSync(file);
  assert.equal(loadState(file, 100000).recoveredFromCorrupt, false);
});

test('R1 main live --once: run1 dan run2 (cron berikut) sama-sama exit 2, nol helper order', () => {
  const dir = tmp();
  const stateFile = join(dir, 'state.json');
  const helperPath = join(dir, 'helper-dummy.py');
  writeFileSync(helperPath, '# dummy, tidak boleh dipanggil\n');
  writeFileSync(stateFile, JSON.stringify({ version: 1, nextOrderN: '17', ordersPlaced: 16 }));
  const env = {
    ...process.env,
    PREDICTED_LIVE: '1', PREDICTED_COMMIT8: C8,
    PREDICTED_STATE_FILE: stateFile,
    PREDICTED_KILL_FILE: join(dir, 'KILL'),
    PREDICTED_LOCK_FILE: join(dir, 'bot.lock'),
    PREDICTED_HELPER: helperPath,
  };
  const botPath = new URL('../src/bot.mjs', import.meta.url).pathname;
  for (let run = 1; run <= 2; run++) {
    const res = spawnSync(process.execPath, [botPath, '--once'], { env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(res.status, 2, `run${run} wajib exit 2, dapat ${res.status}: ${res.stdout} ${res.stderr}`);
    assert.match(res.stderr, /tombstone|state rusak/i);
  }
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).recoveredFromCorrupt, true);
});

test('R1 tick live dengan tombstone ditolak sebelum helper apa pun', async () => {
  const s = defaultState(100000);
  s.recoveredFromCorrupt = true; s.haltReason = 'tombstone uji';
  const { bot, helper } = liveBot({ state: s });
  const res = await bot.tick(RACE.startMs);
  assert.equal(res.action, 'state-corrupt');
  assert.equal(helper.calls.length, 0);
});

test('R1/cheap state minimal {version:1} dan fills>placed = corrupt tombstone', () => {
  const dir = tmp(); const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({ version: 1 }));
  assert.equal(loadState(file, 100000).recoveredFromCorrupt, true);
  assert.equal(loadState(file, 100000).recoveredFromCorrupt, true, 'tombstone minimal tetap persisten');

  const good = defaultState(100000);
  good.fillsBySplit = { 1: 14, 2: 0 }; good.ordersPlaced = 0; good.ordersTagged = 0;
  writeFileSync(file, JSON.stringify(good));
  assert.equal(loadState(file, 100000).recoveredFromCorrupt, true, 'fills 14 > placed 0 mustahil');
});

// --- R2: pending open/unknown/has_more/karantina tidak blokir flatten ---

test('R2 pending flatten di belakang buy open tetap dikirim; tidak plan duplikat', async () => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 7; s.processedSlots = [0]; s.peakEquity = 100000;
  s.pendingOrders = [buyEntry(), flattenEntry()];
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 200, body: { items: [{ client_order_id: `mf1.${C8}.5`, status: 'open' }] } },
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
      // Flatten ack open: journal dipertahankan, plan duplikat dilarang.
      'place-order': { status: 202, body: { order: { status: 'open' } } },
    },
  });
  await bot.tick(RACE.startMs + 45 * 60_000);
  const sells = places(helper).filter((c) => c.payload.side === 'sell');
  assert.equal(sells.length, 1, 'pending flatten wajib dikirim walau buy open di depannya');
  assert.equal(sells[0].payload.client_order_id, `mf1.${C8}.6`);
  assert.equal(s.halted, true, 'drawdown stop tetap dievaluasi');
});

test('R2 buy open + drawdown stop: flatten baru tetap direncanakan; tanpa drawdown tetap blokir', async () => {
  const mk = (equity) => {
    const s = defaultState(100000);
    s.commit8 = C8; s.nextOrderN = 6; s.processedSlots = [0]; s.peakEquity = 100000;
    s.pendingOrders = [buyEntry()];
    return { s, ...liveBot({
      state: s,
      handlers: {
        orders: { status: 200, body: { items: [{ client_order_id: `mf1.${C8}.5`, status: 'open' }] } },
        account: { status: 200, body: { equity } },
        positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
      },
    }) };
  };
  const crash = mk('80000');
  const resCrash = await crash.bot.tick(RACE.startMs + 45 * 60_000);
  assert.ok(places(crash.helper).some((c) => c.payload.side === 'sell'),
    'flatten drawdown wajib jalan walau pending open');
  assert.equal(crash.s.halted, true);
  assert.notEqual(resCrash.action, 'pending-blocked');

  const calm = mk('100000');
  const resCalm = await calm.bot.tick(RACE.startMs + 45 * 60_000);
  assert.equal(resCalm.action, 'pending-blocked');
  assert.equal(places(calm.helper).length, 0, 'order normal tetap diblokir pending open');
  assert.ok(!calm.s.processedSlots.includes(1), 'slot tidak ditandai saat blocked normal');
});

test('R2 has_more + drawdown: flatten jalan; has_more tanpa drawdown: order baru blokir', async () => {
  const mk = (equity) => {
    const s = defaultState(100000);
    s.commit8 = C8; s.nextOrderN = 6; s.peakEquity = 100000;
    return { s, ...liveBot({
      state: s,
      handlers: {
        orders: { status: 200, body: { items: [], has_more: true } },
        account: { status: 200, body: { equity } },
        positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
      },
    }) };
  };
  const crash = mk('80000');
  await crash.bot.tick(RACE.startMs);
  assert.ok(places(crash.helper).some((c) => c.payload.side === 'sell'),
    'has_more tidak boleh menunda flatten');
  const calm = mk('100000');
  const res = await calm.bot.tick(RACE.startMs);
  assert.equal(res.action, 'pending-blocked');
  assert.equal(places(calm.helper).length, 0);
});

test('R2 pending unknown (tanpa status) tua: FATAL eskalasi + flatten tetap jalan', async () => {
  const logs = [];
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 6; s.processedSlots = [0]; s.peakEquity = 100000;
  const old = buyEntry();
  old.createdAt = new Date(RACE.startMs - 3 * 3_600_000).toISOString();
  s.pendingOrders = [old];
  const { bot, helper } = liveBot({
    state: s, logs,
    handlers: {
      orders: { status: 200, body: { items: [{ client_order_id: `mf1.${C8}.5` }] } }, // tanpa status
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs + 45 * 60_000);
  assert.ok(logs.some((l) => /FATAL pending .* eskalasi operator/.test(l)),
    `log eskalasi wajib ada: ${logs.join(' | ')}`);
  assert.ok(places(helper).some((c) => c.payload.side === 'sell'));
});

// --- R3: halt seed venue + has_more sebelum order baru ---

test('R3 halt pending kosong: flatten seed n dari venue (41 -> 42) walau has_more', async () => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 2; s.halted = true; s.haltReason = 'uji';
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: {
        status: 200,
        body: { items: [{ client_order_id: `mf1.${C8}.41`, status: 'filled' }], has_more: true },
      },
      account: { status: 200, body: { equity: '90000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs);
  assert.ok(helper.calls.some((c) => c.command === 'orders'), 'jalur halt wajib seed orders venue');
  const sell = places(helper).find((c) => c.payload.side === 'sell');
  assert.ok(sell, 'flatten halt tetap jalan walau has_more');
  assert.equal(sell.payload.client_order_id, `mf1.${C8}.42`, 'n wajib hasil seed venue, bukan state basi 2');
});

test('R3 halt pace: has_more memblokir pace, tanpa has_more pace seed n venue', async () => {
  const mk = (hasMore) => {
    const s = defaultState(100000);
    s.commit8 = C8; s.nextOrderN = 2; s.halted = true; s.haltReason = 'uji';
    return { s, ...liveBot({
      state: s,
      handlers: {
        orders: {
          status: 200,
          body: { items: [{ client_order_id: `mf1.${C8}.41`, status: 'filled' }], has_more: hasMore },
        },
      },
    }) };
  };
  const slot20 = RACE.startMs + 20 * 45 * 60_000;
  const blocked = mk(true);
  const resBlocked = await blocked.bot.tick(slot20);
  assert.equal(resBlocked.action, 'pending-blocked');
  assert.equal(places(blocked.helper).length, 0, 'pace halt wajib diblokir has_more');

  const open = mk(false);
  await open.bot.tick(slot20);
  assert.ok(places(open.helper).length >= 1, 'pace halt jalan bila seed bersih');
  assert.equal(places(open.helper)[0].payload.client_order_id, `mf1.${C8}.42`);
});

// --- R4: bind journal/existing/rejected divalidasi ulang ---

const bindArgs = (dir, client, extra = {}) => ({
  handle: 'fresh-handle', makefunAccountId: 'acct-test', agentId: 'agt-test',
  symbol: 'BTC-USD', referencePrice: 90000, live: true, client,
  outFile: join(dir, 'PREDICTED.json'),
  ...extra,
});

test('R4 journal bind tamper far-below/cap ditolak sebelum helper, PREDICTED tidak ditulis', async () => {
  const nonce = computeBindNonce('acct-test', 'agt-test');
  for (const order of [
    // limit nyaris pasar: far-below bypass
    { client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', time_in_force: 'gtc', qty: '1', limit_price: '89999.00' },
    // far-below lolos tapi notional $900 >> cap $10
    { client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', time_in_force: 'gtc', qty: '1', limit_price: '900.00' },
  ]) {
    const dir = tmp();
    const outFile = join(dir, 'PREDICTED.json');
    writeFileSync(`${outFile}.journal.json`, JSON.stringify({ handle: 'fresh-handle', order }));
    let placeCalls = 0;
    const client = { placePayload: async () => { placeCalls += 1; return { status: 202, body: {} }; } };
    await assert.rejects(() => runBind(bindArgs(dir, client)), /far-below|cap target/);
    assert.equal(placeCalls, 0, 'journal tamper tidak boleh sampai helper');
    assert.equal(existsSync(outFile), false);
    assert.ok(existsSync(`${outFile}.journal.json`), 'journal dipertahankan buat cek manual');
  }
});

test('R4 ack bind rejected + receipt cocok = throw, journal utuh, rerun sah sukses payload sama', async () => {
  const dir = tmp();
  const nonce = computeBindNonce('acct-test', 'agt-test');
  const sent = [];
  const rejecting = {
    placePayload: async (payload) => {
      sent.push(structuredClone(payload));
      return { status: 202, body: { order: { status: 'rejected' }, receipt: { client_order_id: nonce } } };
    },
  };
  await assert.rejects(() => runBind(bindArgs(dir, rejecting)), /rejected.*BUKAN bind sukses/);
  assert.equal(existsSync(join(dir, 'PREDICTED.json')), false);
  assert.ok(existsSync(join(dir, 'PREDICTED.json.journal.json')));

  const accepting = {
    placePayload: async (payload) => {
      sent.push(structuredClone(payload));
      return { status: 202, body: { order: { status: 'open' }, receipt: { client_order_id: nonce } } };
    },
  };
  const res = await runBind(bindArgs(dir, accepting));
  assert.equal(res.dryRun, false);
  assert.deepEqual(sent[1], sent[0], 'rerun wajib payload journal persis sama');
  assert.ok(existsSync(join(dir, 'PREDICTED.json')));
});

test('R4 existing PREDICTED tamper/status gagal ditolak, existing sah alreadyBound nol order', async () => {
  const nonce = computeBindNonce('acct-test', 'agt-test');
  let placeCalls = 0;
  const client = { placePayload: async () => { placeCalls += 1; return { status: 202, body: {} }; } };

  const dirBad = tmp();
  writeFileSync(join(dirBad, 'PREDICTED.json'), JSON.stringify({
    handle: 'fresh-handle',
    order: {
      client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
      type: 'limit', time_in_force: 'gtc', qty: '5', limit_price: '90000.00',
    },
    receipt: { client_order_id: nonce },
  }));
  await assert.rejects(() => runBind(bindArgs(dirBad, client)), /far-below|cap target/);

  const dirFailed = tmp();
  writeFileSync(join(dirFailed, 'PREDICTED.json'), JSON.stringify({
    handle: 'fresh-handle',
    order: {
      client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
      type: 'limit', time_in_force: 'gtc', qty: '0.01111111', limit_price: '900.00',
    },
    receipt: { client_order_id: nonce, status: 'cancelled' },
  }));
  await assert.rejects(() => runBind(bindArgs(dirFailed, client)), /cancelled.*BUKAN bind sukses/);

  const dirGood = tmp();
  writeFileSync(join(dirGood, 'PREDICTED.json'), JSON.stringify({
    handle: 'fresh-handle',
    order: {
      client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
      type: 'limit', time_in_force: 'gtc', qty: '0.01111111', limit_price: '900.00',
    },
    receipt: { client_order_id: nonce },
  }));
  const res = await runBind(bindArgs(dirGood, client));
  assert.equal(res.alreadyBound, true);
  assert.equal(placeCalls, 0);
});

// --- R5: pending duplikat dedupe ---

test('R5 pending duplikat identik: kirim/hitung sekali; duplikat di file = corrupt', async () => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 6; s.processedSlots = [0];
  s.pendingOrders = [buyEntry(), buyEntry()];
  const { bot, helper } = liveBot({ state: s });
  await bot.reconcilePending(1, RACE.startMs + 45 * 60_000);
  assert.equal(places(helper).filter((c) => c.payload.client_order_id === `mf1.${C8}.5`).length, 1);
  assert.equal(s.ordersPlaced, 1);
  assert.equal(s.fillsBySplit[1], 1);
  assert.equal(s.turnoverNotionalUsd, 1000);
  assert.equal(s.pendingOrders.length, 0);

  const dir = tmp(); const file = join(dir, 'state.json');
  const dup = defaultState(100000);
  dup.pendingOrders = [{ clientOrderId: `mf1.${C8}.5` }, { clientOrderId: `mf1.${C8}.5` }];
  writeFileSync(file, JSON.stringify(dup));
  assert.equal(loadState(file, 100000).recoveredFromCorrupt, true);
});

// --- R6: config MAX_ORDER_NOTIONAL + clamp plan ---

test('R6 cap $1000 sah: plan clamp, tick live tidak throw berulang; cap di bawah min ditolak config', async () => {
  assert.throws(() => dryCfg({ PREDICTED_MAX_ORDER_NOTIONAL_USD: '100' }), /MAX_ORDER_NOTIONAL/);
  assert.throws(() => dryCfg({ PREDICTED_MAX_ORDER_NOTIONAL_USD: '399' }), /MAX_ORDER_NOTIONAL/);

  const cfg = liveCfg({ PREDICTED_MAX_ORDER_NOTIONAL_USD: '1000' });
  const plan = planOrders({
    equity: 100000, prices: PRICES, positions: {}, exposure: 0.12, action: 'none',
    fillsInSplit: 0, totalFills: 0, split: 1, elapsedFrac: 0,
    slotsRemainingInSplit: 16, turnoverUsedFrac: 0, cfg, slotId: 0,
  });
  assert.ok(plan.orders.length >= 1);
  assert.ok(plan.orders.every((o) => o.notionalUsd <= 1000),
    `order alami wajib clamp <=1000: ${JSON.stringify(plan.orders.map((o) => o.notionalUsd))}`);

  const { bot, helper } = liveBot({ cfg });
  const res = await bot.tick(RACE.startMs);
  assert.equal(res.action, 'tick');
  assert.ok(places(helper).length >= 1);
  assert.ok(places(helper).every((c) => Number(c.payload.notional) <= 1000));
  assert.ok(bot.state.processedSlots.includes(0), 'slot terproses, bukan throw loop cron');
});

// --- Cheap sekalian QC-ULANG ---

test('cheap pending sell priceRef/qty tamper dikarantina, tidak dikirim', async () => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 6; s.processedSlots = [0];
  const tamper = flattenEntry(`mf1.${C8}.5`);
  tamper.reason = 'rebalance';
  tamper.payload = { ...tamper.payload, qty: '1000' };
  tamper.quantity = 1000; tamper.priceRef = 10; tamper.notionalUsd = 10000;
  s.pendingOrders = [tamper];
  const { bot, helper } = liveBot({ state: s });
  await bot.tick(RACE.startMs + 45 * 60_000);
  assert.equal(places(helper).length, 0);
  assert.equal(s.quarantinedOrders.length, 1);
});

test('cheap has_more string "false" tidak memblokir; ack nested data.status rejected bukan fill', async () => {
  assert.equal(parseOrdersPage({ items: [], has_more: 'false' }).hasMore, false);
  assert.equal(parseOrdersPage({ items: [], has_more: true }).hasMore, true);

  const { bot } = liveBot({
    handlers: { 'place-order': { status: 202, body: { data: { status: 'rejected' } } } },
  });
  await bot.tick(RACE.startMs);
  assert.equal(bot.state.fillsBySplit[1], 0);
  assert.ok(bot.state.ordersFailed >= 1);
});

test('R2 karantina + feed mati + drawdown: flatten tetap jalan qty exact', async () => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 10; s.processedSlots = [0]; s.peakEquity = 100000;
  const foreign = buyEntry('mf1.deadbeef.9');
  foreign.payload = { ...foreign.payload, notional: '999999.00' };
  foreign.notionalUsd = 999999;
  s.pendingOrders = [foreign];
  const { bot, helper } = liveBot({
    state: s,
    fetchImpl: async () => { throw new Error('kraken down'); },
    handlers: {
      account: { status: 200, body: { equity: '80000' } },
      positions: { status: 200, body: { items: [{ symbol: 'BTC-USD', qty: '0.1' }] } },
    },
  });
  await bot.tick(RACE.startMs + 45 * 60_000);
  assert.equal(s.quarantinedOrders.length, 1);
  const sell = places(helper).find((c) => c.payload.side === 'sell');
  assert.ok(sell, 'flatten wajib jalan walau karantina + feed mati');
  assert.equal(sell.payload.qty, '0.1');
  assert.equal(s.halted, true);
});

test('R3/R2 halt pace diblokir pending open (bukan hanya has_more)', async () => {
  const s = defaultState(100000);
  s.commit8 = C8; s.nextOrderN = 6; s.halted = true; s.haltReason = 'uji';
  s.pendingOrders = [buyEntry()];
  const { bot, helper } = liveBot({
    state: s,
    handlers: {
      orders: { status: 200, body: { items: [{ client_order_id: `mf1.${C8}.5`, status: 'open' }] } },
    },
  });
  const res = await bot.tick(RACE.startMs + 20 * 45 * 60_000);
  assert.equal(res.action, 'pending-blocked');
  assert.equal(places(helper).length, 0);
});
