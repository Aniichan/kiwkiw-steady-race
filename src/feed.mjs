// Feed harga Kraken publik — venue predicted.gg tidak mengirim market data,
// feed crypto venue sendiri Kraken (RISET.md §5), jadi quote Kraken selaras.
//
// Endpoint publik tanpa key (docs resmi Kraken, dicek 2026-12-22):
//   GET https://api.kraken.com/0/public/Ticker?pair=XBTUSD,ETHUSD,SOLUSD
//   -> {error: [], result: {XXBTZUSD: {a: [ask,...], b: [bid,...],
//        c: [last, lot]}, XETHZUSD: {...}, SOLUSD: {...}}}
// Kunci result memakai nama internal legacy (XXBTZUSD/XETHZUSD); SOLUSD apa
// adanya. Parser menerima juga kunci display (BTC/USD dsb) jaga-jaga.
//
// Aturan keras (QC-11): feed gagal sebagian/total = throw = NOL order tick
// itu. Harga WAJIB dari book ask/bid valid tidak crossed, spread sehat;
// last trade TIDAK pernah jadi cadangan harga (basi/bad-print), hanya dicek
// kewajarannya terhadap mid. error non-kosong bentuk apa pun = throw.

export const KRAKEN_PAIRS = Object.freeze({
  'BTC-USD': Object.freeze({ pair: 'XBTUSD', keys: ['XXBTZUSD', 'XBTUSD', 'BTC/USD', 'BTCUSD'] }),
  'ETH-USD': Object.freeze({ pair: 'ETHUSD', keys: ['XETHZUSD', 'ETHUSD', 'ETH/USD'] }),
  'SOL-USD': Object.freeze({ pair: 'SOLUSD', keys: ['SOLUSD', 'SOL/USD'] }),
});

export class FeedError extends Error {}

export function krakenTickerUrl(baseUrl, symbols) {
  const pairs = symbols.map((s) => {
    const spec = KRAKEN_PAIRS[s];
    if (!spec) throw new FeedError(`Simbol ${s} tidak ada mapping Kraken — feed ditolak`);
    return spec.pair;
  });
  return `${baseUrl.replace(/\/$/, '')}/0/public/Ticker?pair=${pairs.join(',')}`;
}

function priceOf(ticker, symbol) {
  const ask = Number(ticker?.a?.[0]);
  const bid = Number(ticker?.b?.[0]);
  const last = Number(ticker?.c?.[0]);
  if (!(ask > 0) || !(bid > 0)) {
    throw new FeedError(`Book ${symbol} tidak valid (ask=${ticker?.a?.[0]}, bid=${ticker?.b?.[0]}) — nol order`);
  }
  if (ask < bid) {
    throw new FeedError(`Book ${symbol} crossed tidak valid (ask ${ask} < bid ${bid}) — nol order`);
  }
  const mid = (ask + bid) / 2;
  // Spread gila (>5%) = quote tidak sehat, jangan trade di atasnya.
  if ((ask - bid) / mid > 0.05) {
    throw new FeedError(`Spread ${symbol} ${(100 * (ask - bid) / mid).toFixed(1)}% tidak valid/tidak sehat — nol order`);
  }
  // Last trade jauh dari mid = bad print / data basi: tolak seluruh tick
  // daripada meracuni sampel vol + keputusan. Last 0/hilang diabaikan
  // (book valid sudah cukup).
  if (last > 0 && Math.abs(last - mid) / mid > 0.25) {
    throw new FeedError(`Last ${symbol} ${last} tidak valid: menyimpang >25% dari mid ${mid} (bad print/basi) — nol order`);
  }
  return mid;
}

/** Parse body Ticker Kraken -> {symbol: price}. Simbol hilang/aneh = throw. */
export function parseKrakenTicker(body, symbols) {
  if (!body || typeof body !== 'object') throw new FeedError('Body Kraken bukan objek');
  if ('error' in body && body.error !== undefined && body.error !== null) {
    const isEmptyArray = Array.isArray(body.error) && body.error.length === 0;
    if (!isEmptyArray) {
      const detail = Array.isArray(body.error) ? body.error.join('; ') : String(body.error);
      throw new FeedError(`Kraken error: ${detail}`);
    }
  }
  const result = body.result;
  if (!result || typeof result !== 'object') throw new FeedError('Kraken result hilang');
  const prices = {};
  for (const symbol of symbols) {
    const spec = KRAKEN_PAIRS[symbol];
    if (!spec) throw new FeedError(`Simbol ${symbol} tidak ada mapping Kraken`);
    let ticker = null;
    for (const key of spec.keys) {
      if (result[key]) { ticker = result[key]; break; }
    }
    if (!ticker) {
      // Cadangan: kunci apa pun yang memuat base asset (mis. varian nama baru).
      const base = symbol.split('-')[0].replace('BTC', 'XBT');
      const hit = Object.entries(result).find(([k]) => k.includes(base) && k.includes('USD'));
      ticker = hit?.[1] ?? null;
    }
    if (!ticker) throw new FeedError(`Harga ${symbol} tidak valid dari Kraken — nol order`);
    const price = priceOf(ticker, symbol);
    if (!price || !Number.isFinite(price)) {
      throw new FeedError(`Harga ${symbol} tidak valid dari Kraken — nol order`);
    }
    prices[symbol] = price;
  }
  return prices;
}

/**
 * Ambil harga semua simbol dalam SATU request publik.
 * opts.fetchImpl injeksi mock test. Gagal apa pun = FeedError (nol order).
 */
export async function fetchKrakenPrices(cfg, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const url = krakenTickerUrl(cfg.krakenBaseUrl, cfg.symbols);
  let res;
  try {
    res = await fetchImpl(url, {
      headers: { accept: 'application/json', 'user-agent': 'KiwkiwSteady/1.0 (makefun-predicted bot)' },
      signal: AbortSignal.timeout(cfg.feedTimeoutMs),
    });
  } catch (err) {
    throw new FeedError(`Fetch Kraken gagal: ${err.message}`);
  }
  if (!res.ok) throw new FeedError(`Kraken HTTP ${res.status} — nol order`);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new FeedError('Body Kraken bukan JSON — nol order');
  }
  return parseKrakenTicker(body, cfg.symbols);
}
