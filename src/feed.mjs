// Feed harga publik Kraken. Venue race tidak menyediakan market data,
// jadi harga referensi diambil dari ticker publik Kraken: satu request
// untuk BTC/ETH/SOL sekaligus, harga mid dari bid/ask terbaik.
//
// Sikap modul ini paranoid dengan sengaja: book crossed, spread lebar,
// error dari Kraken, atau angka tidak masuk akal semuanya ditolak.
// Harga yang salah lebih berbahaya daripada tidak ada harga, karena
// bot akan rebalance berdasarkan kebohongan itu. Kalau feed gagal,
// pemanggil memakai harga terakhir di state (atau tidak order sama
// sekali bila belum pernah ada harga).

export class FeedError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'FeedError';
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

// Pemetaan simbol venue -> pair Kraken dan kunci responsnya. Kraken
// memakai nama warisan XBT untuk bitcoin dan prefix X/Z di kunci hasil.
export const KRAKEN_PAIRS = Object.freeze({
  'BTC-USD': Object.freeze({ pair: 'XBTUSD', resultKey: 'XXBTZUSD' }),
  'ETH-USD': Object.freeze({ pair: 'ETHUSD', resultKey: 'XETHZUSD' }),
  'SOL-USD': Object.freeze({ pair: 'SOLUSD', resultKey: 'SOLUSD' }),
});

export const MAX_SPREAD_FRACTION = 0.05;
export const MAX_LAST_DEVIATION = 0.25;
export const MAX_JUMP_FRACTION = 0.60;

export function krakenTickerUrl(baseUrl, symbols) {
  const pairs = symbols.map((symbol) => {
    const entry = KRAKEN_PAIRS[symbol];
    if (!entry) throw new FeedError(`simbol tidak punya pair Kraken: ${symbol}`);
    return entry.pair;
  });
  return `${String(baseUrl).replace(/\/+$/, '')}/0/public/Ticker?pair=${pairs.join(',')}`;
}

function parsePriceField(value, label) {
  const num = Array.isArray(value) ? Number(value[0]) : Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new FeedError(`${label} bukan harga positif: ${JSON.stringify(value)}`);
  }
  return num;
}

// Parse body ticker Kraken menjadi { 'BTC-USD': {bid, ask, mid, last} }.
// Setiap simbol yang diminta wajib ada dan valid; satu saja rusak maka
// seluruh tick ditolak supaya bot tidak rebalance setengah buta.
export function parseKrakenTicker(body, symbols) {
  if (!body || typeof body !== 'object') {
    throw new FeedError('respons Kraken bukan object');
  }
  const errors = body.error;
  if (errors !== undefined) {
    const hasError = Array.isArray(errors) ? errors.length > 0 : Boolean(errors);
    if (hasError) {
      throw new FeedError(`Kraken mengembalikan error: ${JSON.stringify(errors).slice(0, 200)}`);
    }
  }
  const result = body.result;
  if (!result || typeof result !== 'object') {
    throw new FeedError('respons Kraken tanpa field result');
  }
  const prices = {};
  for (const symbol of symbols) {
    const entry = KRAKEN_PAIRS[symbol];
    if (!entry) throw new FeedError(`simbol tidak dikenal feed: ${symbol}`);
    const row = result[entry.resultKey] ?? result[entry.pair];
    if (!row || typeof row !== 'object') {
      throw new FeedError(`ticker Kraken kehilangan ${symbol} (${entry.resultKey})`);
    }
    const ask = parsePriceField(row.a, `${symbol} ask`);
    const bid = parsePriceField(row.b, `${symbol} bid`);
    if (bid > ask) {
      throw new FeedError(`${symbol} book crossed: bid ${bid} > ask ${ask}`);
    }
    const mid = (ask + bid) / 2;
    const spread = (ask - bid) / mid;
    if (spread > MAX_SPREAD_FRACTION) {
      throw new FeedError(
        `${symbol} spread ${(spread * 100).toFixed(2)}% melebihi batas ${MAX_SPREAD_FRACTION * 100}%`,
      );
    }
    let last = null;
    if (row.c !== undefined) {
      last = parsePriceField(row.c, `${symbol} last`);
      // Last trade hanya sanity check, tidak pernah jadi harga pakai.
      // Menyimpang jauh dari mid berarti bad print / data basi.
      if (Math.abs(last - mid) / mid > MAX_LAST_DEVIATION) {
        throw new FeedError(
          `${symbol} last ${last} menyimpang >${MAX_LAST_DEVIATION * 100}% dari mid ${mid}`,
        );
      }
    }
    prices[symbol] = { bid, ask, mid, last, spread };
  }
  return prices;
}

// Lompatan harga ekstrem dari sampel terakhir ditahan: bisa jadi crash
// beneran, bisa jadi data rusak. Bot low-turnover tidak perlu bereaksi
// dalam satu tick; konfirmasi tick berikutnya yang memutuskan.
export function checkPriceJumps(prices, lastPrices) {
  const jumps = [];
  for (const [symbol, quote] of Object.entries(prices)) {
    const previous = lastPrices?.[symbol];
    if (!Number.isFinite(previous) || previous <= 0) continue;
    const change = Math.abs(quote.mid - previous) / previous;
    if (change > MAX_JUMP_FRACTION) {
      jumps.push({ symbol, previous, current: quote.mid, change });
    }
  }
  return jumps;
}

export async function fetchKrakenPrices({
  baseUrl = 'https://api.kraken.com',
  symbols,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new FeedError('fetch tidak tersedia di runtime ini');
  }
  if (!Array.isArray(symbols) || symbols.length === 0) {
    throw new FeedError('fetchKrakenPrices butuh daftar simbol non-kosong');
  }
  const url = krakenTickerUrl(baseUrl, symbols);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new FeedError(`feed Kraken timeout sesudah ${timeoutMs}ms`, { cause: err });
    }
    throw new FeedError(`feed Kraken gagal dihubungi: ${err?.message ?? err}`, { cause: err });
  } finally {
    clearTimeout(timer);
  }
  if (!response || typeof response !== 'object') {
    throw new FeedError('feed Kraken mengembalikan respons kosong');
  }
  if (response.ok === false || (Number.isFinite(response.status) && response.status >= 400)) {
    throw new FeedError(`feed Kraken HTTP ${response.status}`);
  }
  let body;
  try {
    body = typeof response.json === 'function' ? await response.json() : response;
  } catch (err) {
    throw new FeedError('feed Kraken mengembalikan JSON rusak', { cause: err });
  }
  return parseKrakenTicker(body, symbols);
}

// Harga pakai per simbol dari hasil parse: mid, dibulatkan ke 8 desimal
// supaya state tidak menyimpan derau float yang tidak berarti.
export function midPrices(prices) {
  const out = {};
  for (const [symbol, quote] of Object.entries(prices)) {
    out[symbol] = Math.round(quote.mid * 1e8) / 1e8;
  }
  return out;
}
