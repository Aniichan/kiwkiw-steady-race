// Adapter predicted.gg lewat helper Secure Vault — BUKAN env key, BUKAN fetch
// langsung ke venue.
//
// Jalur: child_process `python3 <helper> account|positions|orders|
// place-order <file.json>`; helper menyuntikkan Bearer surrogate dari vault
// connection custom.predicted-gg dan mencetak {status, body} JSON ke stdout
// (exit 1 bila status non-2xx, stdout tetap JSON). Bot tidak pernah melihat key.
//
// Kontrak order (docs resmi https://predicted.gg/skill.md + openapi.json):
// - client_order_id wajib, pola ^[A-Za-z0-9._:\-]{1,64}$, idempotent:
//   body sama + id sama = order pertama dijawab lagi; body beda = 409.
// - Race tag persis di client_order_id: mf1.<commit8>.<n> (100% order race).
// - Amounts decimal STRING. Tepat satu qty/notional. Kebijakan bot:
//   buy = notional, sell/close = qty (persis dari positions bila flatten).
// - Payload WHITELIST field + simbol race saja (QC-08): field asing
//   (termasuk extended_hours/stop_price yang tidak pernah dipakai bot) dan
//   simbol di luar BTC/ETH/SOL-USD ditolak sebelum helper disentuh.
// - Qty sell dibulatkan ke BAWAH (QC-09) agar tidak pernah melebihi holding;
//   notional buy dipotong ke sen ke bawah agar tidak melewati cap.
// - 429 hormati Retry-After, di-cap 120 detik (QC-12). CATATAN: helper hanya
//   meneruskan {status, body}, header Retry-After TIDAK sampai ke bot. Maka
//   order kena 429 tidak di-retry cepat: pending journal dipertahankan, tick
//   cron berikut (15 mnt) mencoba payload+id yang sama persis. Read kena 429
//   di-retry dengan backoff panjang ter-cap.
// - Sell melebihi holding ditolak cash_only; close pakai qty persis positions.
//
// Dry-run: placeOrder = ack simulasi; read helper ditolak. NOL child_process,
// NOL jaringan dari client ini.

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RACE_SYMBOLS } from './config.mjs';

export const CLIENT_ORDER_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const RACE_TAG_RE = /^mf1\.([0-9a-f]{8})\.([1-9][0-9]*)$/;
export const BIND_ID_RE = /^mf1:[a-z2-7]{40}$/;
export const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

/** Field payload yang boleh dikirim bot. Di luar ini = field asing, tolak. */
export const PAYLOAD_FIELDS = Object.freeze([
  'client_order_id', 'symbol', 'asset_class', 'side', 'type',
  'time_in_force', 'qty', 'notional', 'limit_price',
]);

/** Cap tidur retry (QC-12): retry_after body tidak boleh menahan lock 24 jam. */
export const MAX_RETRY_SLEEP_MS = 120_000;

export class HelperError extends Error {
  constructor(message, { status = null, body = null, ambiguous = false } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    // ambiguous = order mungkin sudah sampai venue (timeout/output rusak).
    // Pending journal wajib dipertahankan; retry hanya payload+id sama persis.
    this.ambiguous = ambiguous;
  }
}

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

export function isDecimalString(v) {
  return typeof v === 'string' && DECIMAL_RE.test(v) && Number(v) > 0;
}

/**
 * Angka -> decimal string venue (tanpa eksponen, tanpa nol ekor),
 * dibulatkan ke BAWAH pada maxDecimals. Sell qty tidak pernah naik
 * melebihi holding (QC-09); notional/limit tidak pernah naik melewati cap.
 */
export function formatDecimal(value, maxDecimals = 8) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`formatDecimal: nilai harus > 0, dapat ${value}`);
  }
  const scale = 10 ** maxDecimals;
  // Epsilon kecil hanya menolong galat float pada nilai yang persis di grid
  // (mis. 0.1*1e8); tidak cukup untuk menaikkan 0.123456789 ke 0.12345679.
  const floored = Math.floor(value * scale + 1e-6) / scale;
  if (!(floored > 0)) {
    throw new Error(`formatDecimal: ${value} terlalu kecil untuk ${maxDecimals} desimal`);
  }
  let s = floored.toFixed(maxDecimals);
  // Uang (2 desimal) dipertahankan persis "500.00"; qty dipangkas nol ekornya.
  if (maxDecimals > 2 && s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (!DECIMAL_RE.test(s) || Number(s) <= 0) {
    throw new Error(`formatDecimal: hasil tidak valid dari ${value}: ${s}`);
  }
  return s;
}

export function parseDecimal(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v.trim())) return Number(v);
  return null;
}

/**
 * Klasifikasi status order venue (QC-03). Hanya filled/partially_filled
 * yang boleh dihitung fill. rejected/cancelled/expired = failed.
 * open/accepted/pending = belum fill (jangan hitung, jangan buang journal).
 * Status hilang sama sekali = 'unknown' (bentuk ack belum terverifikasi;
 * bot memperlakukannya eksplisit, bukan diam-diam fill di reconcile).
 */
export function classifyOrderStatus(status) {
  if (status === null || status === undefined || status === '') return 'unknown';
  const s = String(status).toLowerCase();
  if (s === 'filled' || s === 'partially_filled' || s === 'partial_fill') return 'filled';
  if (['rejected', 'cancelled', 'canceled', 'expired', 'failed'].includes(s)) return 'failed';
  if (['open', 'accepted', 'pending', 'new', 'working', 'resting'].includes(s)) return 'open';
  return 'unknown';
}

/** Status dari ack place-order {order:{status}} / {status} / bersarang
 * {data:{status}} / {data:{order:{status}}}; null bila tak ada di mana pun. */
export function ackOrderStatus(body) {
  if (!body || typeof body !== 'object') return null;
  return body.order?.status ?? body.status ??
    body.data?.order?.status ?? body.data?.status ?? null;
}

/**
 * Payload order race persis docs. Order tanpa tag mf1.<commit8>.<n> yang
 * cocok commit8 config DITOLAK di sini, sebelum helper disentuh.
 * order: {symbol, side, notionalUsd (buy) | quantity (sell), quantityExact?}
 * quantityExact = string qty persis dari positions (flatten/close penuh).
 */
export function buildOrderPayload(order, cfg, clientOrderId) {
  const m = RACE_TAG_RE.exec(clientOrderId || '');
  if (!m) {
    throw new Error(`Order tanpa tag race mf1.<commit8>.<n> ditolak: ${clientOrderId}`);
  }
  if (m[1] !== cfg.commit8) {
    throw new Error(`Tag commit8 ${m[1]} != config ${cfg.commit8} — order ditolak`);
  }
  if (!cfg.symbols.includes(order.symbol)) {
    throw new Error(`Symbol order ${order.symbol} di luar simbol race config ${cfg.symbols.join(',')} — ditolak`);
  }
  const base = {
    client_order_id: clientOrderId,
    symbol: order.symbol,
    asset_class: 'crypto',
    side: order.side,
    type: 'market',
    time_in_force: 'gtc',
  };
  if (order.side === 'buy') {
    const cap = cfg.maxOrderNotionalUsd ?? 25_000;
    if (!(order.notionalUsd > 0) || order.notionalUsd > cap) {
      throw new Error(`Notional buy ${order.notionalUsd} di luar cap order $${cap} — ditolak`);
    }
    return { ...base, notional: formatDecimal(order.notionalUsd, 2) };
  }
  if (order.side === 'sell') {
    const qty = order.quantityExact !== undefined && order.quantityExact !== null
      ? String(order.quantityExact)
      : formatDecimal(order.quantity, 8); // floor: tidak melebihi holding
    if (!isDecimalString(qty)) throw new Error(`Qty sell bukan decimal string > 0: ${qty}`);
    return { ...base, qty };
  }
  throw new Error(`Side tidak dikenal: ${order.side}`);
}

/**
 * Validasi payload mentah sebelum helper (race tag ATAU bind nonce saja).
 * Whitelist field + simbol (QC-08), kombinasi side/type/amount persis
 * kebijakan bot: race = market (buy notional / sell qty);
 * bind = limit buy qty + limit_price.
 */
export function assertPayloadShape(payload, { allowBind = false, symbols = RACE_SYMBOLS } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Payload order bukan objek');
  }
  for (const key of Object.keys(payload)) {
    if (!PAYLOAD_FIELDS.includes(key)) {
      throw new Error(`Field asing tidak dikenal di payload order: ${key} — ditolak`);
    }
  }
  const id = payload.client_order_id;
  if (!id || !CLIENT_ORDER_ID_RE.test(id)) {
    throw new Error(`client_order_id melanggar pola venue: ${id}`);
  }
  const tagged = RACE_TAG_RE.test(id);
  const bind = allowBind && BIND_ID_RE.test(id);
  if (!tagged && !bind) {
    throw new Error(`client_order_id tanpa tag race/bind ditolak: ${id}`);
  }
  if (!symbols.includes(payload.symbol)) {
    throw new Error(`Symbol ${payload.symbol} di luar whitelist simbol race ${symbols.join(',')} — ditolak`);
  }
  if (payload.asset_class !== 'crypto') throw new Error('asset_class wajib crypto (purity race)');
  if (!['buy', 'sell'].includes(payload.side)) throw new Error(`side tidak valid: ${payload.side}`);
  if (!['market', 'limit'].includes(payload.type)) throw new Error(`type tidak valid: ${payload.type}`);
  if (!['gtc', 'day'].includes(payload.time_in_force)) {
    throw new Error(`time_in_force tidak valid: ${payload.time_in_force}`);
  }
  const hasQty = payload.qty !== undefined;
  const hasNotional = payload.notional !== undefined;
  if (hasQty === hasNotional) throw new Error('Tepat satu dari qty/notional wajib ada');
  if (hasQty && !isDecimalString(payload.qty)) throw new Error(`qty bukan decimal string: ${payload.qty}`);
  if (hasNotional && !isDecimalString(payload.notional)) {
    throw new Error(`notional bukan decimal string: ${payload.notional}`);
  }
  if (payload.type === 'limit' && !isDecimalString(payload.limit_price)) {
    throw new Error(`limit_price wajib decimal string: ${payload.limit_price}`);
  }
  if (payload.type === 'market' && payload.limit_price !== undefined) {
    throw new Error('market order tidak boleh membawa limit_price');
  }
  if (bind) {
    if (payload.type !== 'limit' || payload.side !== 'buy' || !hasQty) {
      throw new Error('Bind order wajib limit buy qty far-below-touch');
    }
  } else {
    if (payload.type !== 'market') throw new Error('Order race wajib type market');
    if (payload.side === 'buy' && !hasNotional) throw new Error('Buy race wajib notional');
    if (payload.side === 'sell' && !hasQty) throw new Error('Sell race wajib qty');
  }
  return payload;
}

/** Parse stdout helper {status, body}. Output rusak = ambiguous untuk order. */
export function parseHelperOutput(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || '').trim());
  } catch {
    throw new HelperError('Output helper bukan JSON — status order tidak diketahui', { ambiguous: true });
  }
  if (!parsed || typeof parsed.status !== 'number' || !('body' in parsed)) {
    throw new HelperError('Output helper bukan bentuk {status, body}', { ambiguous: true });
  }
  return parsed;
}

function bodyCode(body) {
  return body && typeof body === 'object' ? (body.code || body.error || '') : '';
}

export class PredictedClient {
  /**
   * opts.execFileImpl(file, args, options, callback) — injeksi mock test.
   * opts.sleep, opts.random — injeksi test backoff.
   */
  constructor(cfg, opts = {}) {
    this.cfg = cfg;
    this.execFileImpl = opts.execFileImpl || execFile;
    this.sleep = opts.sleep || sleepDefault;
    this.random = opts.random || Math.random;
    // Config ketat sudah menolak negatif; jaga-jaga cfg manual di test.
    this.maxRetries = Math.max(0, Math.min(5, Math.floor(cfg.maxRetries ?? 3)));
  }

  /** Satu panggilan helper. Mengembalikan {status, body} apa adanya. */
  runHelper(args) {
    if (this.cfg.dryRun) {
      return Promise.reject(new Error('Helper vault dipanggil saat dry-run — dilarang'));
    }
    return new Promise((resolve, reject) => {
      this.execFileImpl(
        this.cfg.pythonBin,
        [this.cfg.helperPath, ...args],
        { timeout: this.cfg.helperTimeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          // Helper exit 1 pada status non-2xx tapi stdout tetap {status,body}.
          if (stdout && String(stdout).trim()) {
            try {
              resolve(parseHelperOutput(stdout));
              return;
            } catch (parseErr) {
              reject(parseErr);
              return;
            }
          }
          const detail = String(stderr || err?.message || 'tanpa output').slice(0, 300);
          reject(new HelperError(`Helper gagal tanpa output JSON: ${detail}`, { ambiguous: true }));
        },
      );
    });
  }

  async readWithRetry(command) {
    let lastErr;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const { status, body } = await this.runHelper([command]);
      if (status >= 200 && status < 300) return body;
      const err = new HelperError(
        `Helper ${command} HTTP ${status} ${bodyCode(body)}`.trim(),
        { status, body },
      );
      const retryable = status === 429 || status >= 500;
      if (!retryable || attempt === this.maxRetries) throw err;
      lastErr = err;
      // Retry-After tidak diteruskan helper: 429 tunggu panjang (30dtk x 2^n),
      // 5xx backoff biasa. Semua tidur di-cap 120 dtk (QC-12). Read idempotent.
      const retryAfterSec = parseDecimal(
        body?.details?.retry_after ?? body?.retry_after ?? body?.details?.retry_after_seconds,
      );
      const rawWaitMs = retryAfterSec && retryAfterSec > 0
        ? retryAfterSec * 1000
        : status === 429
          ? 30_000 * 2 ** attempt
          : this.cfg.retryBaseMs * 2 ** attempt + this.random() * 250;
      await this.sleep(Math.min(MAX_RETRY_SLEEP_MS, Math.max(0, rawWaitMs)));
    }
    throw lastErr;
  }

  getAccount() { return this.readWithRetry('account'); }
  getPositions() { return this.readWithRetry('positions'); }
  getOrders() { return this.readWithRetry('orders'); }

  /**
   * Kirim payload persis (race tag, atau bind bila allowBind).
   * Retry hanya 5xx/ambiguous dengan payload+id SAMA (idempotent venue).
   * 429: langsung lempar (pending journal + cron berikut = hormati Retry-After
   * yang tidak terlihat). 4xx lain: lempar, tidak di-retry.
   * Dry-run: ack simulasi, nol helper/jaringan. Bind TIDAK boleh dry-run di sini
   * (bind.mjs menangani dry-run-nya sendiri sebelum client dibuat live).
   */
  async placePayload(payload, { allowBind = false } = {}) {
    assertPayloadShape(payload, {
      allowBind,
      symbols: allowBind ? RACE_SYMBOLS : this.cfg.symbols,
    });
    const cap = this.cfg.maxOrderNotionalUsd ?? 25_000;
    if (payload.notional !== undefined && Number(payload.notional) > cap) {
      throw new Error(`Notional ${payload.notional} melewati cap order $${cap} — ditolak sebelum helper`);
    }
    if (payload.qty !== undefined && Number(payload.qty) > 1_000_000) {
      throw new Error(`Qty ${payload.qty} tidak masuk akal — ditolak sebelum helper`);
    }
    if (this.cfg.dryRun) {
      if (allowBind) throw new Error('Bind order tidak boleh lewat client dry-run');
      return { dryRun: true, status: 202, body: { simulated: true }, payload };
    }
    let lastErr;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const { status, body } = await this.placeViaTempFile(payload);
        if (status >= 200 && status < 300) return { status, body, payload };
        const err = new HelperError(
          `place-order HTTP ${status} ${bodyCode(body)}`.trim(),
          { status, body },
        );
        if (status < 500 || attempt === this.maxRetries) throw err;
        lastErr = err;
      } catch (err) {
        if (err instanceof HelperError && err.status !== null && err.status < 500) throw err;
        if (attempt === this.maxRetries) throw err;
        lastErr = err; // ambiguous/5xx: idempotent retry payload sama persis
      }
      const wait = this.cfg.retryBaseMs * 2 ** attempt + this.random() * 250;
      await this.sleep(Math.min(MAX_RETRY_SLEEP_MS, Math.max(0, wait)));
    }
    throw lastErr;
  }

  placeOrder(order, clientOrderId) {
    return this.placePayload(buildOrderPayload(order, this.cfg, clientOrderId));
  }

  async placeViaTempFile(payload) {
    const dir = mkdtempSync(join(tmpdir(), 'predicted-order-'));
    const file = join(dir, 'order.json');
    try {
      writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
      return await this.runHelper(['place-order', file]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// --- Mapping response (bentuk persis diverifikasi pos utama saat agent fresh;
// parser toleran terhadap varian items/positions/array yang lazim, tapi
// menolak nilai mustahil diam-diam) ---

export function parseAccountEquity(body) {
  const candidates = [
    body?.equity, body?.equity_usd, body?.portfolio_value,
    body?.account?.equity, body?.account?.equity_usd, body?.account?.portfolio_value,
    body?.portfolio?.equity, body?.data?.equity,
  ];
  for (const c of candidates) {
    const equity = parseDecimal(c);
    if (equity !== null && equity > 0) return equity;
  }
  throw new Error(`Equity akun tidak terbaca dari response account: ${JSON.stringify(body).slice(0, 200)}`);
}

function itemsOf(body, keys) {
  if (Array.isArray(body)) return body;
  for (const k of keys) if (Array.isArray(body?.[k])) return body[k];
  return null;
}

/** -> { positions: {SYM: qtyNumber}, exactQty: {SYM: "qty-string-persis"} } */
export function parsePositions(body) {
  const items = itemsOf(body, ['items', 'positions', 'data']);
  if (!items) throw new Error(`Response positions tidak dikenal: ${JSON.stringify(body).slice(0, 200)}`);
  const positions = {};
  const exactQty = {};
  for (const item of items) {
    const symbol = item?.symbol;
    const qtyRaw = item?.qty ?? item?.quantity ?? item?.position_qty ?? item?.amount;
    if (!symbol || typeof symbol !== 'string') {
      throw new Error(`Posisi tanpa symbol valid: ${JSON.stringify(item).slice(0, 120)}`);
    }
    const qty = parseDecimal(qtyRaw);
    if (qty === null) {
      // Termasuk qty eksponen '1e-2': jangan dibuang diam-diam.
      throw new Error(`Qty posisi ${symbol} tidak terbaca: ${qtyRaw}`);
    }
    if (qty < 0) throw new Error(`Qty posisi ${symbol} negatif (${qty}) — bentuk tak terduga, nol order`);
    if (qty === 0) continue;
    if (symbol in positions) {
      throw new Error(`Posisi ${symbol} duplikat di response — bentuk tak terduga, nol order`);
    }
    positions[symbol] = qty;
    // String persis dari venue untuk close; number diformat ulang tanpa eksponen.
    exactQty[symbol] = typeof qtyRaw === 'string' ? qtyRaw : formatDecimal(qty, 12);
    if (!isDecimalString(exactQty[symbol])) {
      throw new Error(`Qty exact posisi ${symbol} bukan decimal string: ${exactQty[symbol]}`);
    }
  }
  return { positions, exactQty };
}

/** -> [{clientOrderId, status, symbol, side}] dari response orders. */
export function parseOrders(body) {
  return parseOrdersPage(body).orders;
}

/** Seperti parseOrders + sinyal pagination has_more (seed n bisa tak lengkap). */
export function parseOrdersPage(body) {
  const items = itemsOf(body, ['items', 'orders', 'data']);
  if (!items) throw new Error(`Response orders tidak dikenal: ${JSON.stringify(body).slice(0, 200)}`);
  const orders = items.map((item) => {
    const o = item?.order && typeof item.order === 'object' ? item.order : item;
    return {
      clientOrderId: o?.client_order_id ?? null,
      status: o?.status ?? null,
      symbol: o?.symbol ?? null,
      side: o?.side ?? null,
    };
  });
  // has_more hanya true bila boolean true / string 'true' / 1 persis —
  // string 'false' tidak boleh terbaca true dan memblokir order (QC-ULANG).
  const rawHasMore = body && !Array.isArray(body) ? (body.has_more ?? body.hasMore) : undefined;
  const hasMore = rawHasMore === true || rawHasMore === 'true' || rawHasMore === 1;
  return { orders, hasMore };
}

/** n terbesar dari tag mf1.<commit8>.<n> yang sudah ada di venue (0 bila tak ada). */
export function maxTaggedN(orders, commit8) {
  let max = 0;
  for (const o of orders) {
    const m = RACE_TAG_RE.exec(o.clientOrderId || '');
    if (m && m[1] === commit8) max = Math.max(max, Number(m[2]));
  }
  return max;
}
