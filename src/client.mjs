// Klien predicted.gg untuk bot race.
//
// Prinsip keamanan yang dijaga modul ini:
//   1. API key tidak pernah masuk proses Node. Satu-satunya jalur live
//      adalah helper vault (predicted.py) yang menyuntikkan kredensial
//      dari Secure Vault di sisi Python.
//   2. Kalau ada env yang berbau key terisi, klien menolak jalan. Itu
//      mencegah key bocor lewat konfigurasi cron yang salah tempel.
//   3. Default-nya dry-run: semua order hanya dicatat di ledger lokal
//      in-memory dan dibalas ack simulasi. Live butuh PREDICTED_LIVE=1
//      secara eksplisit, bukan sekadar "truthy".

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SYMBOLS = Object.freeze(['BTC-USD', 'ETH-USD', 'SOL-USD']);

export const DEFAULT_HELPER_PATH =
  '/home/hatch/workspace/custom-connectors/custom.predicted-gg/bin/predicted.py';

const FORBIDDEN_ENV_KEYS = Object.freeze([
  'PREDICTED_API_KEY',
  'PREDICTED_SECRET',
  'PREDICTED_SECRET_KEY',
  'PREDICTED_PRIVATE_KEY',
  'PREDICTED_BEARER_TOKEN',
  'PREDICTED_ACCESS_TOKEN',
]);

const ORDER_SIDES = Object.freeze(['buy', 'sell']);
const ORDER_TYPES = Object.freeze(['market', 'limit']);
const TIME_IN_FORCE = Object.freeze(['gtc', 'ioc', 'fok', 'day']);

// ---------------------------------------------------------------- errors

export class PredictedError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = new.target.name;
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.code !== undefined) this.code = options.code;
  }
}

export class ConfigError extends PredictedError {}

export class ValidationError extends PredictedError {}

export class HttpError extends PredictedError {
  constructor(status, body, command) {
    super(`predicted.gg ${command} gagal: HTTP ${status} ${summarizeBody(body)}`);
    this.status = status;
    this.body = body;
    this.command = command;
  }

  // 4xx selain 429/408 berarti venue menolak definitif: order yang sama
  // tidak akan diterima kalau dikirim ulang apa adanya.
  get definitive() {
    return this.status >= 400 && this.status < 500
      && this.status !== 408 && this.status !== 429;
  }

  get rateLimited() {
    return this.status === 429;
  }
}

export class TimeoutError extends PredictedError {
  constructor(command, timeoutMs) {
    super(`predicted.gg ${command} timeout sesudah ${timeoutMs}ms`);
    this.command = command;
    this.timeoutMs = timeoutMs;
    // Timeout pada order = ambigu: venue mungkin sudah menerima.
    this.ambiguous = true;
  }
}

export class HelperError extends PredictedError {}

// ------------------------------------------------------------ env guards

export function assertNoEnvKey(env = process.env) {
  // Daftar eksplisit + pola PREDICTED_*KEY/TOKEN/SECRET/PASSWORD supaya
  // varian nama (PREDICTED_TOKEN, PREDICTED_GG_API_KEY, ...) tidak lolos.
  const names = new Set(FORBIDDEN_ENV_KEYS);
  for (const name of Object.keys(env ?? {})) {
    if (/^PREDICTED_.*(KEY|TOKEN|SECRET|PASSWORD)$/.test(name)) names.add(name);
  }
  for (const name of names) {
    const value = env?.[name];
    if (value !== undefined && String(value).trim() !== '') {
      throw new ConfigError(
        `${name} terisi di environment. Key hanya boleh hidup di Secure Vault `
        + 'dan dipakai lewat helper predicted.py; hapus env itu lalu ulangi.',
      );
    }
  }
}

// Boolean env sengaja ketat: hanya "1" dan "0". Nilai seperti "true" atau
// "yes" hampir selalu typo konfigurasi, dan typo di gerbang live/kill
// tidak boleh diam-diam berubah arti.
export function parseStrictFlag(raw, name) {
  if (raw === undefined || raw === null || raw === '') return false;
  if (raw === '1') return true;
  if (raw === '0') return false;
  throw new ConfigError(`${name} harus persis "1" atau "0", diterima: ${JSON.stringify(raw)}`);
}

export function validateCommit8(commit8) {
  if (typeof commit8 !== 'string' || !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new ConfigError(
      `commit8 harus 8 hex huruf kecil, diterima: ${JSON.stringify(commit8)}`,
    );
  }
  return commit8;
}

// Tag race: mf1.<commit8>.<n>. n mulai dari 1 dan naik monoton; alokasi n
// adalah tanggung jawab bot (persisten di state), klien hanya memformat
// dan memvalidasi supaya tag cacat tidak pernah sampai ke venue.
export function makeClientTag(commit8, n) {
  validateCommit8(commit8);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new ValidationError(`nomor urut tag harus integer >= 1, diterima: ${n}`);
  }
  return `mf1.${commit8}.${n}`;
}

export function parseClientTag(tag) {
  if (typeof tag !== 'string') return null;
  const match = /^mf1\.([0-9a-f]{8})\.([1-9][0-9]*)$/.exec(tag);
  if (!match) return null;
  return { commit8: match[1], n: Number(match[2]) };
}

// ------------------------------------------------------- decimal strings

// Venue menerima angka sebagai decimal string. Kita validasi bentuknya di
// sini supaya float JavaScript yang sudah kehilangan presisi (mis. 1e-7
// atau 0.30000000000000004) tidak lolos menjadi payload.
export function toDecimalString(value, field) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new ValidationError(`${field} harus angka positif, diterima: ${value}`);
    }
    // toFixed(8) lalu pangkas nol ekor: cukup untuk qty/notional crypto
    // dan stabil, tidak menghasilkan notasi eksponensial.
    const fixed = value.toFixed(8).replace(/\.?0+$/, '');
    if (fixed === '' || fixed === '0') {
      throw new ValidationError(`${field} terlalu kecil untuk 8 desimal: ${value}`);
    }
    return fixed;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(trimmed) || Number(trimmed) <= 0) {
      throw new ValidationError(`${field} bukan decimal string positif: ${JSON.stringify(value)}`);
    }
    return trimmed;
  }
  throw new ValidationError(`${field} harus number atau decimal string, diterima: ${typeof value}`);
}

export function decimalToNumber(value, field = 'nilai') {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) {
    throw new ValidationError(`${field} bukan angka valid: ${JSON.stringify(value)}`);
  }
  return num;
}

// ------------------------------------------------------------ order shape

const ORDER_INPUT_FIELDS = new Set([
  'symbol', 'side', 'type', 'qty', 'notional',
  'limitPrice', 'timeInForce', 'clientOrderId',
]);

export function validateOrderInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('order harus berupa object');
  }
  for (const field of Object.keys(input)) {
    if (!ORDER_INPUT_FIELDS.has(field)) {
      throw new ValidationError(`field order tidak dikenal: ${field}`);
    }
  }
  if (!SYMBOLS.includes(input.symbol)) {
    throw new ValidationError(
      `simbol di luar whitelist ${SYMBOLS.join('/')}: ${JSON.stringify(input.symbol)}`,
    );
  }
  if (!ORDER_SIDES.includes(input.side)) {
    throw new ValidationError(`side harus buy/sell, diterima: ${JSON.stringify(input.side)}`);
  }
  const type = input.type ?? 'market';
  if (!ORDER_TYPES.includes(type)) {
    throw new ValidationError(`type harus market/limit, diterima: ${JSON.stringify(input.type)}`);
  }
  const hasQty = input.qty !== undefined && input.qty !== null;
  const hasNotional = input.notional !== undefined && input.notional !== null;
  if (hasQty === hasNotional) {
    throw new ValidationError('order wajib tepat satu dari qty / notional');
  }
  if (type === 'limit') {
    if (input.limitPrice === undefined || input.limitPrice === null) {
      throw new ValidationError('order limit wajib limitPrice');
    }
  } else if (input.limitPrice !== undefined && input.limitPrice !== null) {
    throw new ValidationError('order market tidak boleh membawa limitPrice');
  }
  const tif = input.timeInForce ?? (type === 'limit' ? 'gtc' : 'ioc');
  if (!TIME_IN_FORCE.includes(tif)) {
    throw new ValidationError(`timeInForce tidak dikenal: ${JSON.stringify(input.timeInForce)}`);
  }
  if (input.clientOrderId !== undefined && !parseClientTag(input.clientOrderId)) {
    throw new ValidationError(
      `clientOrderId harus tag mf1.<commit8>.<n>: ${JSON.stringify(input.clientOrderId)}`,
    );
  }
  return {
    symbol: input.symbol,
    side: input.side,
    type,
    qty: hasQty ? toDecimalString(input.qty, 'qty') : undefined,
    notional: hasNotional ? toDecimalString(input.notional, 'notional') : undefined,
    limitPrice: type === 'limit' ? toDecimalString(input.limitPrice, 'limitPrice') : undefined,
    timeInForce: tif,
    clientOrderId: input.clientOrderId,
  };
}

// Payload persis bentuk venue: snake_case, decimal string, hanya field
// yang relevan. Tidak ada field ekstra yang diselipkan.
export function buildOrderPayload(input) {
  const order = validateOrderInput(input);
  const payload = {
    symbol: order.symbol,
    asset_class: 'crypto',
    side: order.side,
    type: order.type,
    time_in_force: order.timeInForce,
  };
  if (order.qty !== undefined) payload.qty = order.qty;
  if (order.notional !== undefined) payload.notional = order.notional;
  if (order.limitPrice !== undefined) payload.limit_price = order.limitPrice;
  if (order.clientOrderId !== undefined) payload.client_order_id = order.clientOrderId;
  return payload;
}

// ------------------------------------------------------- response parsing

export function summarizeBody(body) {
  if (body === undefined || body === null) return '(body kosong)';
  let text;
  try {
    text = typeof body === 'string' ? body : JSON.stringify(body);
  } catch {
    text = String(body);
  }
  text = redactSecrets(text);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

// Jaga-jaga: kalau venue/helper memantulkan sesuatu yang mirip kredensial
// di pesan error, jangan ikut tercetak ke log bot.
export function redactSecrets(text) {
  return String(text)
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1[redacted]')
    .replace(/("(?:api[_-]?key|secret|token|authorization)"\s*:\s*")[^"]*(")/gi, '$1[redacted]$2');
}

// Helper mencetak JSON {status, body}. Sebagian perintah mungkin mencetak
// body langsung; dua-duanya diterima, tapi output non-JSON adalah error
// keras supaya kegagalan helper tidak menyamar jadi data kosong.
export function parseHelperOutput(stdout, command) {
  const text = String(stdout ?? '').trim();
  if (text === '') {
    throw new HelperError(`helper ${command} tidak mencetak apa-apa`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new HelperError(
      `helper ${command} mencetak non-JSON: ${summarizeBody(text)}`,
      { cause: err },
    );
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && 'status' in parsed && 'body' in parsed) {
    return { status: Number(parsed.status), body: parsed.body };
  }
  return { status: 200, body: parsed };
}

function unwrap(body) {
  if (body && typeof body === 'object' && !Array.isArray(body)
      && body.data !== undefined && Object.keys(body).length <= 2) {
    return body.data;
  }
  return body;
}

export function extractList(body, keys) {
  const inner = unwrap(body);
  if (Array.isArray(inner)) return inner;
  if (inner && typeof inner === 'object') {
    for (const key of keys) {
      if (Array.isArray(inner[key])) return inner[key];
    }
  }
  throw new HelperError(`respons list tidak berbentuk array: ${summarizeBody(body)}`);
}

export function normalizeOrder(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new HelperError(`order venue bukan object: ${summarizeBody(raw)}`);
  }
  return {
    orderId: raw.order_id ?? raw.id ?? null,
    clientOrderId: raw.client_order_id ?? raw.clientOrderId ?? null,
    symbol: raw.symbol ?? null,
    side: raw.side ?? null,
    type: raw.type ?? null,
    status: typeof raw.status === 'string' ? raw.status.toLowerCase() : null,
    qty: raw.qty ?? raw.quantity ?? null,
    notional: raw.notional ?? null,
    filledQty: raw.filled_qty ?? raw.filled_quantity ?? null,
    raw,
  };
}

export function normalizeAccount(body) {
  const inner = unwrap(body);
  const account = inner?.account && typeof inner.account === 'object' ? inner.account : inner;
  if (!account || typeof account !== 'object') {
    throw new HelperError(`respons account bukan object: ${summarizeBody(body)}`);
  }
  const equityRaw = account.equity ?? account.equity_usd ?? account.balance
    ?? account.cash ?? account.starting_cash;
  return {
    equity: equityRaw === undefined ? null : decimalToNumber(equityRaw, 'equity'),
    cash: account.cash === undefined ? null : decimalToNumber(account.cash, 'cash'),
    startingCash: account.starting_cash === undefined
      ? null : decimalToNumber(account.starting_cash, 'starting_cash'),
    status: account.status ?? null,
    raw: account,
  };
}

export function normalizePosition(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new HelperError(`posisi venue bukan object: ${summarizeBody(raw)}`);
  }
  const qtyRaw = raw.qty ?? raw.quantity ?? raw.amount ?? 0;
  return {
    symbol: raw.symbol ?? null,
    qty: decimalToNumber(qtyRaw, 'qty posisi'),
    avgPrice: raw.avg_price === undefined && raw.average_price === undefined
      ? null : decimalToNumber(raw.avg_price ?? raw.average_price, 'avg_price'),
    raw,
  };
}

// ---------------------------------------------------------- helper runner

// Runner bawaan: spawn python3 <helper> <command> [file-payload.json].
// Payload order ditulis ke file temp (bukan argv) supaya tidak terlihat
// di daftar proses dan tidak kena batas panjang argumen. File dihapus
// sesudahnya apa pun hasilnya.
export async function spawnHelperRunner({ command, payload, helperPath, pythonPath, timeoutMs }) {
  let tempDir = null;
  const args = [helperPath, command];
  try {
    if (payload !== undefined) {
      tempDir = await mkdtemp(join(tmpdir(), 'predicted-order-'));
      const payloadPath = join(tempDir, 'payload.json');
      await writeFile(payloadPath, JSON.stringify(payload), { mode: 0o600 });
      args.push(payloadPath);
    }
    const stdout = await runProcess(pythonPath, args, timeoutMs, command);
    return parseHelperOutput(stdout, command);
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function runProcess(bin, args, timeoutMs, command) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new TimeoutError(command, timeoutMs));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new HelperError(`gagal menjalankan helper ${command}: ${err.message}`, { cause: err }));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        // Helper vault mencetak {status, body} lalu exit 1 untuk HTTP
        // non-2xx. Itu bukan kegagalan helper: teruskan stdout supaya
        // pemanggil mengklasifikasikan HttpError (422 definitif vs
        // 429/5xx ambigu), bukan HelperError ambigu untuk semuanya.
        try {
          const parsed = parseHelperOutput(stdout, command);
          if (parsed.status >= 300) {
            resolve(stdout);
            return;
          }
        } catch { /* bukan JSON status: jatuh ke HelperError di bawah */ }
        reject(new HelperError(
          `helper ${command} exit ${code}: ${summarizeBody(stderr || stdout)}`,
        ));
        return;
      }
      resolve(stdout);
    });
  });
}

// ----------------------------------------------------------------- client

export class PredictedClient {
  constructor(options = {}) {
    const env = options.env ?? process.env;
    assertNoEnvKey(env);
    this.live = options.live ?? parseStrictFlag(env.PREDICTED_LIVE, 'PREDICTED_LIVE');
    this.helperPath = options.helperPath ?? env.PREDICTED_HELPER ?? DEFAULT_HELPER_PATH;
    this.pythonPath = options.pythonPath ?? env.PREDICTED_PYTHON ?? 'python3';
    this.timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new ConfigError(`timeoutMs harus positif, diterima: ${this.timeoutMs}`);
    }
    this.runner = options.runner ?? spawnHelperRunner;
    this.simEquity = options.simEquity ?? 100_000;
    if (!Number.isFinite(this.simEquity) || this.simEquity <= 0) {
      throw new ConfigError(`simEquity harus positif, diterima: ${this.simEquity}`);
    }
    // Ledger dry-run: order simulasi hidup di sini saja. Proses baru =
    // ledger kosong; kebenaran lintas-restart dipegang state bot.
    this.simOrders = [];
    this.simSeq = 0;
  }

  static fromEnv(env = process.env, overrides = {}) {
    return new PredictedClient({ env, ...overrides });
  }

  get dryRun() {
    return !this.live;
  }

  async #call(command, payload) {
    let result;
    try {
      result = await this.runner({
        command,
        payload,
        helperPath: this.helperPath,
        pythonPath: this.pythonPath,
        timeoutMs: this.timeoutMs,
      });
    } catch (err) {
      if (err instanceof PredictedError) throw err;
      throw new HelperError(`helper ${command} gagal: ${err?.message ?? err}`, { cause: err });
    }
    // Runner injeksi (test) boleh mengembalikan string stdout mentah.
    const { status, body } = typeof result === 'string'
      ? parseHelperOutput(result, command)
      : result;
    if (!Number.isFinite(status)) {
      throw new HelperError(`helper ${command} mengembalikan status tidak valid: ${status}`);
    }
    if (status >= 300) throw new HttpError(status, body, command);
    return body;
  }

  async getAccount() {
    if (this.dryRun) {
      return {
        equity: this.simEquity,
        cash: this.simEquity,
        startingCash: this.simEquity,
        status: 'simulated',
        simulated: true,
        raw: null,
      };
    }
    return { ...normalizeAccount(await this.#call('account')), simulated: false };
  }

  async getPositions() {
    if (this.dryRun) {
      const bySymbol = new Map();
      for (const order of this.simOrders) {
        if (order.status !== 'filled' || order.qtyNumber === null) continue;
        const signed = order.side === 'buy' ? order.qtyNumber : -order.qtyNumber;
        bySymbol.set(order.symbol, (bySymbol.get(order.symbol) ?? 0) + signed);
      }
      return [...bySymbol.entries()]
        .filter(([, qty]) => Math.abs(qty) > 1e-12)
        .map(([symbol, qty]) => ({ symbol, qty, avgPrice: null, simulated: true, raw: null }));
    }
    const body = await this.#call('positions');
    return extractList(body, ['positions', 'items', 'results']).map(normalizePosition);
  }

  async getOrders() {
    if (this.dryRun) {
      return this.simOrders.map((order) => ({ ...order.public, simulated: true }));
    }
    const body = await this.#call('orders');
    return extractList(body, ['orders', 'items', 'results']).map(normalizeOrder);
  }

  async getFills() {
    if (this.dryRun) {
      return this.simOrders
        .filter((order) => order.status === 'filled')
        .map((order) => ({
          orderId: order.public.orderId,
          clientOrderId: order.public.clientOrderId,
          symbol: order.symbol,
          side: order.side,
          qty: order.public.qty,
          notional: order.public.notional,
          simulated: true,
          raw: null,
        }));
    }
    const body = await this.#call('fills');
    return extractList(body, ['fills', 'items', 'results']).map((raw) => ({
      orderId: raw.order_id ?? raw.id ?? null,
      clientOrderId: raw.client_order_id ?? null,
      symbol: raw.symbol ?? null,
      side: raw.side ?? null,
      qty: raw.qty ?? raw.quantity ?? null,
      price: raw.price ?? null,
      simulated: false,
      raw,
    }));
  }

  // Kirim order. Di dry-run tidak ada jaringan dan tidak ada helper:
  // ack simulasi dikembalikan dan order masuk ledger lokal. Market
  // simulasi langsung filled; limit simulasi resting (open) karena kita
  // tidak punya buku order untuk menilai apakah harga tersentuh.
  async placeOrder(input) {
    const payload = buildOrderPayload(input);
    if (this.dryRun) {
      this.simSeq += 1;
      const status = payload.type === 'market' ? 'filled' : 'open';
      const publicOrder = {
        orderId: `sim-${this.simSeq}`,
        clientOrderId: payload.client_order_id ?? null,
        symbol: payload.symbol,
        side: payload.side,
        type: payload.type,
        status,
        qty: payload.qty ?? null,
        notional: payload.notional ?? null,
        filledQty: status === 'filled' ? (payload.qty ?? null) : null,
        raw: null,
      };
      this.simOrders.push({
        symbol: payload.symbol,
        side: payload.side,
        status,
        qtyNumber: payload.qty === undefined ? null : Number(payload.qty),
        public: publicOrder,
      });
      return { ...publicOrder, simulated: true, payload };
    }
    const body = await this.#call('place-order', payload);
    const inner = unwrap(body);
    const rawOrder = inner?.order && typeof inner.order === 'object' ? inner.order : inner;
    if (!rawOrder || typeof rawOrder !== 'object') {
      throw new HelperError(`ack place-order bukan object: ${summarizeBody(body)}`);
    }
    const normalized = normalizeOrder(rawOrder);
    // Ack tanpa status sama sekali: venue menerima request (HTTP 2xx)
    // tapi bentuk respons belum terverifikasi live. Perlakukan sebagai
    // accepted, bukan filled, supaya bot tidak mengarang fill.
    if (normalized.status === null) normalized.status = 'accepted';
    if (normalized.clientOrderId === null) {
      normalized.clientOrderId = payload.client_order_id ?? null;
    }
    return { ...normalized, simulated: false, payload };
  }

  async cancelOrder(orderRef) {
    if (typeof orderRef !== 'string' || orderRef.trim() === '') {
      throw new ValidationError('cancelOrder butuh order id / client tag non-kosong');
    }
    const ref = orderRef.trim();
    if (this.dryRun) {
      const found = this.simOrders.find(
        (order) => order.public.orderId === ref || order.public.clientOrderId === ref,
      );
      if (!found) {
        throw new HttpError(404, { error: `order simulasi tidak ditemukan: ${ref}` }, 'cancel-order');
      }
      if (found.status === 'filled') {
        throw new HttpError(409, { error: 'order simulasi sudah filled, tidak bisa cancel' }, 'cancel-order');
      }
      found.status = 'cancelled';
      found.public.status = 'cancelled';
      return { ...found.public, simulated: true };
    }
    // Helper vault asli TIDAK punya perintah cancel-order (cek --help:
    // account/positions/orders/instruments/taxonomy/status/leaderboard/
    // agent/place-order/upload-avatar/fills/window). Jangan panggil
    // perintah karangan lalu mengklaim cancelled; gagal jelas di sini.
    // Bot sendiri tidak pernah cancel (market-only, journal pending).
    throw new HelperError(
      `cancel live tidak didukung helper vault (tidak ada perintah cancel-order): ${ref}`,
    );
  }

  // Ringkasan ledger simulasi buat laporan dry-run / test.
  simulatedSummary() {
    const filled = this.simOrders.filter((order) => order.status === 'filled').length;
    const open = this.simOrders.filter((order) => order.status === 'open').length;
    const cancelled = this.simOrders.filter((order) => order.status === 'cancelled').length;
    return { total: this.simOrders.length, filled, open, cancelled };
  }
}

export function isDefinitiveReject(err) {
  return err instanceof HttpError && err.definitive;
}

export function isAmbiguous(err) {
  if (err instanceof TimeoutError) return true;
  if (err instanceof HttpError) return err.status >= 500 || err.rateLimited;
  return err instanceof HelperError;
}
