// Strategi murni: fungsi-fungsi tanpa I/O. Semua keputusan trading
// (exposure target, rebalance, pace fills, flatten) dihitung di sini
// dari angka yang diberikan bot, sehingga bisa diuji unit tanpa
// jaringan, tanpa state file, tanpa helper.
//
// Tesis race: rank memakai MPPM gamma=10 yang menghukum varians,
// jadi exposure kecil dan stabil mengalahkan bot agresif. Maka:
// long-only equal-weight BTC/ETH/SOL, gross exposure mengikuti target
// volatilitas, rebalance hanya kalau deviasi melewati deadband,
// turnover dibatasi keras, dan pace fills dijaga supaya gerbang
// minimum fills tercapai tanpa trading berlebihan.

export const WIB_OFFSET_MS = 7 * 60 * 60_000;
export const SPLIT_MINUTES = 12 * 60;

// ------------------------------------------------------------- waktu WIB
// Split race: split1 19:00-07:00 WIB, split2 07:00-19:00 WIB.
// Semua perhitungan memakai aritmetika UTC+7 eksplisit, tidak bergantung
// timezone mesin (VM berjalan UTC, cron tidak peduli, tapi split peduli).

export function wibParts(nowMs) {
  const shifted = new Date(nowMs + WIB_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

export function wibDayKey(nowMs) {
  const p = wibParts(nowMs);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

// Kunci split unik per jendela 12 jam. Split1 yang mulai 19:00 tanggal D
// dan berakhir 07:00 tanggal D+1 memakai tanggal D sebagai jangkar,
// supaya fill jam 02:00 pagi tercatat di split yang sama dengan fill
// jam 20:00 malam sebelumnya.
export function splitInfo(nowMs) {
  const p = wibParts(nowMs);
  const minutesOfDay = p.hour * 60 + p.minute;
  if (p.hour >= 19) {
    return {
      key: `${wibDayKey(nowMs)}#split1`,
      name: 'split1',
      minutesIntoSplit: minutesOfDay - 19 * 60,
      minutesRemaining: SPLIT_MINUTES - (minutesOfDay - 19 * 60),
    };
  }
  if (p.hour < 7) {
    const anchorMs = nowMs - 24 * 60 * 60_000;
    const into = minutesOfDay + 5 * 60; // 19:00 -> 24:00 = 300 menit
    return {
      key: `${wibDayKey(anchorMs)}#split1`,
      name: 'split1',
      minutesIntoSplit: into,
      minutesRemaining: SPLIT_MINUTES - into,
    };
  }
  const into = minutesOfDay - 7 * 60;
  return {
    key: `${wibDayKey(nowMs)}#split2`,
    name: 'split2',
    minutesIntoSplit: into,
    minutesRemaining: SPLIT_MINUTES - into,
  };
}

// ---------------------------------------------------------- volatilitas

// Volatilitas terealisasi sederhana dari sampel harga bertimestamp:
// simpangan baku log-return, diskalakan ke harian memakai jarak waktu
// rata-rata antar sampel. Butuh minimal 4 sampel (3 return) per simbol;
// di bawah itu hasilnya null dan pemanggil memakai exposure default.
export function realizedVolDaily(samples, symbol) {
  const rows = samples
    .filter((s) => s.symbol === symbol && Number.isFinite(s.price) && s.price > 0)
    .sort((a, b) => a.t - b.t);
  if (rows.length < 4) return null;
  const returns = [];
  let totalGapMs = 0;
  for (let i = 1; i < rows.length; i += 1) {
    const gap = rows[i].t - rows[i - 1].t;
    if (gap <= 0) continue;
    returns.push(Math.log(rows[i].price / rows[i - 1].price));
    totalGapMs += gap;
  }
  if (returns.length < 3) return null;
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const variance = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / returns.length;
  const stdevPerStep = Math.sqrt(variance);
  const avgGapMs = totalGapMs / returns.length;
  const stepsPerDay = (24 * 60 * 60_000) / avgGapMs;
  return stdevPerStep * Math.sqrt(stepsPerDay);
}

// Vol portofolio didekati rata-rata vol per simbol yang tersedia.
// Korelasi antar crypto tinggi, jadi rata-rata sederhana cukup jujur
// untuk tujuan sizing kasar ini.
export function portfolioVolDaily(samples, symbols) {
  const vols = symbols
    .map((symbol) => realizedVolDaily(samples, symbol))
    .filter((vol) => vol !== null && Number.isFinite(vol) && vol > 0);
  if (vols.length === 0) return null;
  return vols.reduce((sum, vol) => sum + vol, 0) / vols.length;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// Exposure gross target = target vol harian / vol terealisasi,
// di-clamp 5-20% equity. Vol nol/tidak diketahui -> exposure default.
// Vol sangat rendah tidak boleh membuat exposure meledak: clamp atas
// yang bekerja. Vol sangat tinggi tidak membuat bot keluar total:
// clamp bawah menjaga kehadiran + pace fills tetap masuk akal.
export function targetExposure({ volDaily, config }) {
  if (!Number.isFinite(volDaily) || volDaily <= 0) {
    return clamp(config.defaultExposure, config.minExposure, config.maxExposure);
  }
  return clamp(config.targetVolDaily / volDaily, config.minExposure, config.maxExposure);
}

// ------------------------------------------------------------- pace fills

// Berapa fill pace yang perlu dikejar pada tick ini.
//
// Aturan: defisit terhadap target per split dikejar bertahap. Semakin
// dekat akhir split, semakin mendesak. Satu order pace per ~50 menit
// sisa waktu adalah ritme dasar; di 30 menit terakhir semua defisit
// dikejar sekaligus (maks 3 order per tick supaya satu tick tidak
// meledak jadi spray).
export function paceOrdersNeeded({
  fillsThisSplit,
  minutesRemaining,
  targetFillsPerSplit,
  maxPerTick = 3,
}) {
  const deficit = Math.max(0, targetFillsPerSplit - fillsThisSplit);
  if (deficit === 0) return 0;
  if (minutesRemaining <= 30) return Math.min(deficit, maxPerTick);
  const slotsLeft = Math.max(1, Math.floor(minutesRemaining / 50));
  if (deficit >= slotsLeft) return Math.min(deficit - slotsLeft + 1, maxPerTick);
  return 0;
}

// ------------------------------------------------------------ rebalance

function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

// Rencanakan order rebalance menuju equal-weight pada exposure target.
//
// Masukan nilai posisi per simbol dalam USD. Keluaran daftar intent
// {symbol, side, notionalUsd, reason}. Intent jual membawa qty kalau
// harga diketahui supaya bot bisa menjual qty persis (tidak melebihi
// holding). Semua pagar diterapkan di sini: deadband, cap per simbol,
// cap turnover tick, cap order tunggal, notional minimum.
export function planRebalance({
  equity,
  positionValues,
  prices,
  exposure,
  config,
  turnoverBudgetUsd,
}) {
  const intents = [];
  if (!Number.isFinite(equity) || equity <= 0) return intents;
  const symbols = config.symbols;
  const grossTarget = equity * exposure;
  const perSymbolTarget = Math.min(
    grossTarget / symbols.length,
    equity * config.perSymbolCap,
  );
  const currentGross = symbols.reduce(
    (sum, symbol) => sum + Math.max(0, positionValues[symbol] ?? 0),
    0,
  );
  const deviation = Math.abs(currentGross - grossTarget) / equity;
  if (deviation <= config.deadband) return intents;

  const minNotional = effectiveMinNotional(equity, config);
  let budget = Math.min(
    equity * config.maxTurnoverPerTick,
    turnoverBudgetUsd ?? Infinity,
  );
  if (budget < minNotional) return intents;

  // Urutkan dari deviasi terbesar: kalau budget turnover habis di
  // tengah, simbol yang paling melenceng yang diperbaiki duluan.
  const ranked = symbols
    .map((symbol) => ({
      symbol,
      current: Math.max(0, positionValues[symbol] ?? 0),
      delta: perSymbolTarget - Math.max(0, positionValues[symbol] ?? 0),
    }))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

  for (const row of ranked) {
    if (budget < minNotional) break;
    const wanted = Math.abs(row.delta);
    if (wanted < minNotional) continue;
    const notional = roundMoney(Math.min(
      wanted,
      budget,
      config.maxOrderNotionalUsd,
    ));
    if (notional < minNotional) continue;
    const side = row.delta > 0 ? 'buy' : 'sell';
    const intent = { symbol: row.symbol, side, notionalUsd: notional, reason: 'rebalance' };
    if (side === 'sell' && Number.isFinite(prices?.[row.symbol]) && prices[row.symbol] > 0) {
      // Qty jual dibulatkan ke bawah 8 desimal: tidak pernah melebihi
      // nilai yang direncanakan, apalagi melebihi holding.
      intent.qty = Math.floor((notional / prices[row.symbol]) * 1e8) / 1e8;
      if (intent.qty <= 0) continue;
    }
    intents.push(intent);
    budget -= notional;
  }
  return intents;
}

// Notional minimum efektif: config minimum, tapi diskalakan turun untuk
// equity kecil supaya akun $100 tetap bisa trading (1% equity).
export function effectiveMinNotional(equity, config) {
  return Math.min(config.minNotionalUsd, Math.max(1, equity * 0.01));
}

export function paceNotional(equity, config) {
  const scaled = Math.min(config.paceNotionalUsd, equity * 0.01);
  return roundMoney(Math.max(effectiveMinNotional(equity, config), scaled));
}

// Intent pace: order beli kecil bergiliran simbol supaya exposure
// tersebar dan fill tercatat. Beli (bukan jual) karena long-only dan
// pace tidak boleh menggerus posisi di bawah target.
export function planPaceOrders({ count, equity, config, cursor = 0 }) {
  const intents = [];
  const notional = paceNotional(equity, config);
  for (let i = 0; i < count; i += 1) {
    const symbol = config.symbols[(cursor + i) % config.symbols.length];
    intents.push({ symbol, side: 'buy', notionalUsd: notional, reason: 'pace' });
  }
  return intents;
}

// Flatten: jual semua holding positif, termasuk debu di bawah deadband.
// Qty persis dari holding (dibulatkan ke bawah 8 desimal).
export function planFlatten({ holdings, prices }) {
  const intents = [];
  for (const [symbol, qty] of Object.entries(holdings)) {
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const floored = Math.floor(qty * 1e8) / 1e8;
    if (floored <= 0) continue;
    const price = prices?.[symbol];
    intents.push({
      symbol,
      side: 'sell',
      qty: floored,
      notionalUsd: Number.isFinite(price) ? roundMoney(floored * price) : 0,
      reason: 'flatten',
    });
  }
  return intents;
}

// Exposure efektif sesudah drawdown: halve di ambang pertama, nol
// (flatten) di ambang kedua. Mengembalikan juga mode-nya buat log.
export function exposureAfterDrawdown({ exposure, drawdown, config }) {
  if (drawdown >= config.drawdownFlattenAt) {
    return { exposure: 0, mode: 'flatten' };
  }
  if (drawdown >= config.drawdownHalveAt) {
    return { exposure: exposure / 2, mode: 'halved' };
  }
  return { exposure, mode: 'normal' };
}

export function grossExposure(positionValues, equity) {
  if (!Number.isFinite(equity) || equity <= 0) return 0;
  const gross = Object.values(positionValues)
    .reduce((sum, value) => sum + Math.max(0, value || 0), 0);
  return gross / equity;
}
