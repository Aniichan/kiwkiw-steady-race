// Test klien predicted.gg: gerbang env key, dry-run tanpa helper,
// payload/tag, jalur live lewat runner injeksi, dan bentuk error.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ConfigError,
  HelperError,
  HttpError,
  PredictedClient,
  TimeoutError,
  ValidationError,
  assertNoEnvKey,
  buildOrderPayload,
  isAmbiguous,
  isDefinitiveReject,
  makeClientTag,
  parseClientTag,
  parseHelperOutput,
  parseStrictFlag,
  redactSecrets,
  toDecimalString,
} from '../src/client.mjs';

describe('gerbang env key dan flag', () => {
  test('env key terisi ditolak eksplisit', () => {
    assert.throws(
      () => new PredictedClient({ env: { PREDICTED_API_KEY: 'rahasia' } }),
      ConfigError,
    );
    assert.throws(() => assertNoEnvKey({ PREDICTED_SECRET: 'x' }), /Secure Vault/);
    assert.throws(() => assertNoEnvKey({ PREDICTED_BEARER_TOKEN: 'x' }), ConfigError);
  });

  test('env key kosong tidak dianggap terisi', () => {
    assert.doesNotThrow(() => assertNoEnvKey({ PREDICTED_API_KEY: '  ' }));
    assert.doesNotThrow(() => assertNoEnvKey({}));
  });

  test('flag live ketat: hanya 1/0', () => {
    assert.equal(parseStrictFlag('1', 'PREDICTED_LIVE'), true);
    assert.equal(parseStrictFlag('0', 'PREDICTED_LIVE'), false);
    assert.equal(parseStrictFlag(undefined, 'PREDICTED_LIVE'), false);
    assert.throws(() => parseStrictFlag('true', 'PREDICTED_LIVE'), ConfigError);
    assert.throws(() => parseStrictFlag('yes', 'PREDICTED_LIVE'), ConfigError);
    assert.throws(
      () => new PredictedClient({ env: { PREDICTED_LIVE: 'true' } }),
      ConfigError,
    );
  });

  test('default klien adalah dry-run', () => {
    const client = new PredictedClient({ env: {} });
    assert.equal(client.live, false);
    assert.equal(client.dryRun, true);
  });
});

describe('tag race', () => {
  test('format mf1.<commit8>.<n> dan parse bolak-balik', () => {
    assert.equal(makeClientTag('adfb00e3', 1), 'mf1.adfb00e3.1');
    assert.equal(makeClientTag('adfb00e3', 42), 'mf1.adfb00e3.42');
    assert.deepEqual(parseClientTag('mf1.adfb00e3.42'), { commit8: 'adfb00e3', n: 42 });
  });

  test('tag cacat ditolak', () => {
    assert.throws(() => makeClientTag('XYZ', 1), ConfigError);
    assert.throws(() => makeClientTag('adfb00e3', 0), ValidationError);
    assert.throws(() => makeClientTag('adfb00e3', 1.5), ValidationError);
    assert.equal(parseClientTag('mf1:noncebind'), null);
    assert.equal(parseClientTag('mf1.adfb00e3.0'), null);
    assert.equal(parseClientTag(null), null);
  });
});

describe('decimal string dan payload', () => {
  test('angka menjadi decimal string stabil', () => {
    assert.equal(toDecimalString(4000, 'notional'), '4000');
    assert.equal(toDecimalString(0.02209456, 'qty'), '0.02209456');
    assert.equal(toDecimalString('452.60', 'limitPrice'), '452.60');
    assert.throws(() => toDecimalString(0, 'qty'), ValidationError);
    assert.throws(() => toDecimalString(-5, 'qty'), ValidationError);
    assert.throws(() => toDecimalString('1e-7', 'qty'), ValidationError);
    assert.throws(() => toDecimalString(Number.NaN, 'qty'), ValidationError);
  });

  test('payload market buy notional persis bentuk venue', () => {
    const payload = buildOrderPayload({
      symbol: 'BTC-USD', side: 'buy', type: 'market',
      notional: 4000, clientOrderId: 'mf1.adfb00e3.7',
    });
    assert.deepEqual(payload, {
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'market',
      time_in_force: 'ioc',
      notional: '4000',
      client_order_id: 'mf1.adfb00e3.7',
    });
  });

  test('payload limit sell qty membawa limit_price dan gtc', () => {
    const payload = buildOrderPayload({
      symbol: 'ETH-USD', side: 'sell', type: 'limit',
      qty: '1.5', limitPrice: 3000, clientOrderId: 'mf1.adfb00e3.8',
    });
    assert.equal(payload.qty, '1.5');
    assert.equal(payload.limit_price, '3000');
    assert.equal(payload.time_in_force, 'gtc');
    assert.equal(payload.notional, undefined);
  });

  test('order cacat ditolak sebelum helper', () => {
    const base = { symbol: 'BTC-USD', side: 'buy', type: 'market', notional: 100 };
    assert.throws(() => buildOrderPayload({ ...base, symbol: 'DOGE-USD' }), /whitelist/);
    assert.throws(() => buildOrderPayload({ ...base, qty: 1 }), /tepat satu/);
    assert.throws(() => buildOrderPayload({ symbol: 'BTC-USD', side: 'buy' }), /tepat satu/);
    assert.throws(
      () => buildOrderPayload({ ...base, type: 'limit' }),
      /limitPrice/,
    );
    assert.throws(
      () => buildOrderPayload({ ...base, limitPrice: 10 }),
      /market tidak boleh/,
    );
    assert.throws(
      () => buildOrderPayload({ ...base, extended_hours: true }),
      /tidak dikenal/,
    );
    assert.throws(
      () => buildOrderPayload({ ...base, clientOrderId: 'bebas' }),
      /mf1/,
    );
  });
});

describe('dry-run tidak menyentuh helper/jaringan', () => {
  function dryClient() {
    return new PredictedClient({
      env: {},
      simEquity: 50_000,
      runner: async () => { throw new Error('runner tidak boleh dipanggil di dry-run'); },
    });
  }

  test('account/orders/fills simulasi', async () => {
    const client = dryClient();
    const account = await client.getAccount();
    assert.equal(account.equity, 50_000);
    assert.equal(account.simulated, true);
    assert.deepEqual(await client.getOrders(), []);
    assert.deepEqual(await client.getFills(), []);
  });

  test('order market simulasi filled, limit resting, cancel bekerja', async () => {
    const client = dryClient();
    const market = await client.placeOrder({
      symbol: 'BTC-USD', side: 'buy', type: 'market',
      notional: 1000, clientOrderId: 'mf1.adfb00e3.1',
    });
    assert.equal(market.status, 'filled');
    assert.equal(market.simulated, true);

    const limit = await client.placeOrder({
      symbol: 'ETH-USD', side: 'buy', type: 'limit', qty: 1,
      limitPrice: 100, clientOrderId: 'mf1.adfb00e3.2',
    });
    assert.equal(limit.status, 'open');

    const cancelled = await client.cancelOrder('mf1.adfb00e3.2');
    assert.equal(cancelled.status, 'cancelled');

    const fills = await client.getFills();
    assert.equal(fills.length, 1);
    assert.equal(fills[0].clientOrderId, 'mf1.adfb00e3.1');
    assert.deepEqual(client.simulatedSummary(), {
      total: 2, filled: 1, open: 0, cancelled: 1,
    });
  });

  test('cancel order tidak dikenal / sudah filled ditolak', async () => {
    const client = dryClient();
    await client.placeOrder({
      symbol: 'SOL-USD', side: 'buy', type: 'market',
      notional: 10, clientOrderId: 'mf1.adfb00e3.1',
    });
    await assert.rejects(() => client.cancelOrder('mf1.adfb00e3.99'), HttpError);
    await assert.rejects(() => client.cancelOrder('mf1.adfb00e3.1'), /sudah filled/);
    await assert.rejects(() => client.cancelOrder(''), ValidationError);
  });
});

describe('jalur live lewat runner helper', () => {
  test('place-order mengirim payload ke helper dan memparse ack', async () => {
    const calls = [];
    const client = new PredictedClient({
      env: { PREDICTED_LIVE: '1' },
      runner: async (request) => {
        calls.push(request);
        return {
          status: 201,
          body: {
            order_id: 'ord_1',
            client_order_id: 'mf1.adfb00e3.3',
            symbol: 'BTC-USD',
            side: 'buy',
            status: 'filled',
          },
        };
      },
    });
    const ack = await client.placeOrder({
      symbol: 'BTC-USD', side: 'buy', type: 'market',
      notional: 500, clientOrderId: 'mf1.adfb00e3.3',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'place-order');
    assert.equal(calls[0].payload.client_order_id, 'mf1.adfb00e3.3');
    assert.equal(calls[0].payload.notional, '500');
    assert.equal(ack.status, 'filled');
    assert.equal(ack.simulated, false);
  });

  test('ack tanpa status dianggap accepted, bukan filled', async () => {
    const client = new PredictedClient({
      env: { PREDICTED_LIVE: '1' },
      runner: async () => ({ status: 200, body: { order_id: 'ord_2' } }),
    });
    const ack = await client.placeOrder({
      symbol: 'BTC-USD', side: 'buy', type: 'market',
      notional: 500, clientOrderId: 'mf1.adfb00e3.4',
    });
    assert.equal(ack.status, 'accepted');
    assert.equal(ack.clientOrderId, 'mf1.adfb00e3.4');
  });

  test('account/orders/fills/positions live dinormalisasi', async () => {
    const responses = {
      account: { status: 200, body: { equity: '100000.50', cash: '90000' } },
      orders: {
        status: 200,
        body: { orders: [{ order_id: 'o1', client_order_id: 'mf1.adfb00e3.1', status: 'FILLED' }] },
      },
      fills: { status: 200, body: [{ order_id: 'o1', symbol: 'BTC-USD', qty: '0.1' }] },
      positions: { status: 200, body: { positions: [{ symbol: 'BTC-USD', qty: '0.25' }] } },
    };
    const client = new PredictedClient({
      env: { PREDICTED_LIVE: '1' },
      runner: async ({ command }) => responses[command],
    });
    assert.equal((await client.getAccount()).equity, 100000.5);
    assert.equal((await client.getOrders())[0].status, 'filled');
    assert.equal((await client.getFills())[0].qty, '0.1');
    assert.equal((await client.getPositions())[0].qty, 0.25);
  });

  test('HTTP error jelas: 422 definitif, 429/500 ambigu', async () => {
    const make = (status) => new PredictedClient({
      env: { PREDICTED_LIVE: '1' },
      runner: async () => ({ status, body: { error: 'nope' } }),
    });
    const order = {
      symbol: 'BTC-USD', side: 'buy', type: 'market',
      notional: 1, clientOrderId: 'mf1.adfb00e3.1',
    };
    await assert.rejects(
      () => make(422).placeOrder(order),
      (err) => err instanceof HttpError && err.status === 422 && isDefinitiveReject(err),
    );
    await assert.rejects(
      () => make(429).placeOrder(order),
      (err) => err instanceof HttpError && err.rateLimited && isAmbiguous(err),
    );
    await assert.rejects(
      () => make(500).placeOrder(order),
      (err) => err instanceof HttpError && isAmbiguous(err) && !isDefinitiveReject(err),
    );
  });

  test('timeout helper adalah ambigu', async () => {
    const client = new PredictedClient({
      env: { PREDICTED_LIVE: '1' },
      runner: async ({ command, timeoutMs }) => {
        throw new TimeoutError(command, timeoutMs);
      },
    });
    await assert.rejects(
      () => client.getAccount(),
      (err) => err instanceof TimeoutError && isAmbiguous(err),
    );
  });

  test('output helper non-JSON adalah HelperError', () => {
    assert.throws(() => parseHelperOutput('bukan json', 'account'), HelperError);
    assert.throws(() => parseHelperOutput('', 'account'), HelperError);
    assert.deepEqual(
      parseHelperOutput('{"status":200,"body":{"a":1}}', 'account'),
      { status: 200, body: { a: 1 } },
    );
  });

  test('redaksi secret di pesan error', () => {
    const text = redactSecrets('Authorization: Bearer abc123 {"api_key":"xyz"}');
    assert.ok(!text.includes('abc123'));
    assert.ok(!text.includes('xyz'));
  });
});
