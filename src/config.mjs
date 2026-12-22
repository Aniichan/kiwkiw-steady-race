// Konfigurasi bot predicted-crypto-race-01.
//
// Aturan keselamatan (keras):
// - Dry-run adalah DEFAULT. Live hanya bila PREDICTED_LIVE=1 persis.
//   Nilai boolean lain ('true', 'yes', 'on', ...) DITOLAK keras (QC-10):
//   typo cron tidak boleh diam-diam jadi dry-run / non-kill.
// - TIDAK ADA env API key. Key agent fresh (>=19:00 WIB 22 Des 2026) hidup di
//   Secure Vault connection custom.predicted-gg; bot hanya memanggil helper
//   vault (child_process) yang menyuntikkan surrogate Bearer. Bot tidak pernah
//   melihat, menyimpan, atau mencetak key.
// - Agent lama kiwkiw-steady (created sebelum Genesis Lock 12:00Z) TIDAK
//   eligible race. Jangan place order sebelum key agent fresh masuk vault.
// - Live wajib PREDICTED_COMMIT8 = 8 hex pertama commit final repo deliverable
//   (tag client_order_id mf1.<commit8>.<n>). Placeholder 00000000 ditolak live.
// - Simbol race whitelist keras BTC/ETH/SOL-USD (purity crypto + mapping
//   Kraken); duplikat / simbol asing ditolak.

import { homedir } from 'node:os';
import { join } from 'node:path';

export const RACE = Object.freeze({
  slug: 'predicted-crypto-race-01',
  // 22 Des 2026 19:00 WIB (12:00Z) s/d 23 Des 2026 19:00 WIB (12:00Z).
  startMs: Date.parse('2026-12-22T12:00:00Z'),
  endMs: Date.parse('2026-12-23T12:00:00Z'),
  splitMs: Date.parse('2026-12-23T00:00:00Z'), // 07:00 WIB
  minFillsTotal: 10,
  minTaggedRatio: 0.8,
});

export const COMMIT8_RE = /^[0-9a-f]{8}$/;
export const PLACEHOLDER_COMMIT8 = '00000000';
export const SYMBOL_RE = /^[A-Z0-9][A-Z0-9._-]{0,63}$/;
/** Whitelist simbol race (spot crypto Kraken). Di luar ini = tolak. */
export const RACE_SYMBOLS = Object.freeze(['BTC-USD', 'ETH-USD', 'SOL-USD']);

/**
 * Rentang harga masuk akal per simbol (lebar, anti salah simbol/tamper
 * priceRef). Dipakai bind reference (QC-13) + validasi ulang pending
 * non-flatten (QC-ULANG cheap: priceRef tamper membypass cap nilai sell).
 */
export const RACE_PRICE_RANGES = Object.freeze({
  'BTC-USD': Object.freeze([1_000, 1_000_000]),
  'ETH-USD': Object.freeze([10, 100_000]),
  'SOL-USD': Object.freeze([1, 10_000]),
});

/**
 * Cap qty absolut per simbol buat pending non-flatten (QC-ULANG cheap).
 * Generous di atas posisi sah (cap simbol 8% equity $100rb), jauh di
 * bawah qty tamper mustahil. Flatten dikecualikan: qty exact positions
 * venue otoritatif + cash_only venue penolong terakhir.
 */
export const MAX_PENDING_QTY = Object.freeze({
  'BTC-USD': 5,
  'ETH-USD': 200,
  'SOL-USD': 5_000,
});

function boolEnv(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw new Error(
    `Env ${name} wajib persis '1' (hidup) atau '0'/kosong (mati), dapat: ${raw}. ` +
    'Nilai seperti true/yes/on ditolak agar typo tidak diam-diam mengubah mode.',
  );
}

function num(env, name, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string' || !/^-?[0-9]+(\.[0-9]+)?$/.test(raw.trim())) {
    throw new Error(`Env ${name} bukan angka desimal valid: ${raw}`);
  }
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new Error(`Env ${name} bukan angka valid: ${raw}`);
  if (integer && !Number.isInteger(v)) {
    throw new Error(`Env ${name} wajib integer, dapat ${raw}`);
  }
  if (v < min || v > max) {
    throw new Error(`Env ${name} di luar rentang akal sehat ${min}..${max}, dapat ${v}`);
  }
  return v;
}

function frac(env, name, fallback, { min = 0, max = 1 } = {}) {
  return num(env, name, fallback, { min, max });
}

function expandHome(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function loadConfig(env = process.env) {
  if (env.PREDICTED_API_KEY) {
    throw new Error(
      'PREDICTED_API_KEY tidak dipakai lagi dan ditolak: key hanya di Secure Vault ' +
      'connection custom.predicted-gg, bot memanggil helper vault. Hapus env itu.',
    );
  }
  const live = boolEnv(env, 'PREDICTED_LIVE');
  const killSwitch = boolEnv(env, 'PREDICTED_KILL');

  const commit8Raw = (env.PREDICTED_COMMIT8 || '').trim().toLowerCase();
  if (commit8Raw && !COMMIT8_RE.test(commit8Raw)) {
    throw new Error(`PREDICTED_COMMIT8 wajib tepat 8 hex, dapat: ${env.PREDICTED_COMMIT8}`);
  }
  if (live && !commit8Raw) {
    throw new Error(
      'PREDICTED_LIVE=1 tapi PREDICTED_COMMIT8 kosong. Bekukan commit final repo ' +
      'deliverable dulu, set 8 hex pertamanya; semua order race ter-tag mf1.<commit8>.<n>.',
    );
  }
  if (live && commit8Raw === PLACEHOLDER_COMMIT8) {
    throw new Error('PREDICTED_COMMIT8 masih placeholder 00000000 — live ditolak.');
  }
  const commit8 = commit8Raw || PLACEHOLDER_COMMIT8;

  const symbols = (env.PREDICTED_SYMBOLS || 'BTC-USD,ETH-USD,SOL-USD')
    .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (symbols.length === 0) throw new Error('PREDICTED_SYMBOLS kosong');
  if (new Set(symbols).size !== symbols.length) {
    throw new Error(`PREDICTED_SYMBOLS duplikat ditolak: ${symbols.join(',')}`);
  }
  for (const s of symbols) {
    if (!SYMBOL_RE.test(s) || !RACE_SYMBOLS.includes(s)) {
      throw new Error(
        `PREDICTED_SYMBOLS simbol ${s} di luar whitelist race ${RACE_SYMBOLS.join(',')} — ditolak`,
      );
    }
  }

  const krakenBaseUrl = (env.PREDICTED_KRAKEN_BASE_URL || 'https://api.kraken.com').replace(/\/$/, '');
  try {
    const u = new URL(krakenBaseUrl);
    if (!['https:', 'http:'].includes(u.protocol)) throw new Error('protokol');
  } catch {
    throw new Error(`PREDICTED_KRAKEN_BASE_URL bukan URL http(s) valid: ${krakenBaseUrl}`);
  }

  const projectDir = new URL('..', import.meta.url).pathname;
  const cfg = {
    race: RACE,
    live,
    dryRun: !live,
    commit8,
    commit8IsPlaceholder: commit8 === PLACEHOLDER_COMMIT8,
    symbols,
    // Helper vault: satu-satunya jalur ke predicted.gg. Nol env key.
    helperPath: expandHome(
      env.PREDICTED_HELPER ||
      join(homedir(), 'workspace/custom-connectors/custom.predicted-gg/bin/predicted.py'),
    ),
    pythonBin: env.PREDICTED_PYTHON || 'python3',
    helperTimeoutMs: num(env, 'PREDICTED_HELPER_TIMEOUT_MS', 45_000, { min: 1000, max: 120_000, integer: true }),
    // Feed harga publik Kraken (venue tidak mengirim market data).
    krakenBaseUrl,
    feedTimeoutMs: num(env, 'PREDICTED_FEED_TIMEOUT_MS', 15_000, { min: 1000, max: 60_000, integer: true }),

    rebalanceMinutes: num(env, 'PREDICTED_REBALANCE_MINUTES', 45, { min: 5, max: 360, integer: true }),
    pollSeconds: num(env, 'PREDICTED_POLL_SECONDS', 60, { min: 5, max: 3600, integer: true }),
    priceSampleMinutes: num(env, 'PREDICTED_PRICE_SAMPLE_MINUTES', 10, { min: 1, max: 60, integer: true }),

    // Vol-target: MPPM gamma=10 menghukum varians, jadi exposure kecil & steady.
    targetVolDaily: frac(env, 'PREDICTED_TARGET_VOL_DAILY', 0.006, { min: 0.0001, max: 0.1 }), // 0,6%/hari
    defaultExposure: frac(env, 'PREDICTED_DEFAULT_EXPOSURE', 0.12, { min: 0.001, max: 1 }),
    minGrossExposure: frac(env, 'PREDICTED_MIN_GROSS_EXPOSURE', 0.05, { min: 0.001, max: 1 }),
    maxGrossExposure: frac(env, 'PREDICTED_MAX_GROSS_EXPOSURE', 0.20, { min: 0.001, max: 1 }),
    perSymbolCap: frac(env, 'PREDICTED_PER_SYMBOL_CAP', 0.08, { min: 0.001, max: 0.5 }),

    // Cap turnover (fraksi equity).
    turnoverCapPerRebalance: frac(env, 'PREDICTED_TURNOVER_CAP_REBALANCE', 0.08, { min: 0.001, max: 0.5 }),
    turnoverCapRace: num(env, 'PREDICTED_TURNOVER_CAP_RACE', 0.80, { min: 0.01, max: 2 }),

    deadbandFrac: frac(env, 'PREDICTED_DEADBAND_FRAC', 0.01, { min: 0, max: 0.1 }),
    minOrderFrac: frac(env, 'PREDICTED_MIN_ORDER_FRAC', 0.004, { min: 0.0001, max: 0.05 }),

    // Drawdown dari peak equity: reduce = exposure dipotong separuh,
    // stop = flatten + halt (pace min-fills sangat kecil tetap jalan, QC-05).
    drawdownReduce: frac(env, 'PREDICTED_DRAWDOWN_REDUCE', 0.02, { min: 0.001, max: 0.5 }),
    drawdownStop: frac(env, 'PREDICTED_DRAWDOWN_STOP', 0.035, { min: 0.001, max: 0.5 }),

    // Rencana fills: target 7/split (total aman 14) buffer di atas min 10.
    targetFillsPerSplit: num(env, 'PREDICTED_TARGET_FILLS_PER_SPLIT', 7, { min: 5, max: 10, integer: true }),

    // Cap absolut satu order (QC-07): pending journal / payload di atas ini
    // tidak pernah dikirim. Equity paper $100rb; order alami maks ~8% =
    // $8rb, flatten posisi moon bisa ~20% = $20rb; $25rb memberi ruang.
    // R6 (QC-ULANG): cap di bawah order pace min ($400 di equity $100rb)
    // ditolak config; cap kecil yang sah (mis. $1.000) tidak lagi membuat
    // planAndSend melempar tiap tick — strategy men-clamp order alami/pace
    // non-flatten ke cap ini.
    maxOrderNotionalUsd: num(env, 'PREDICTED_MAX_ORDER_NOTIONAL_USD', 25_000, { min: 400, max: 100_000 }),

    // R2 (QC-ULANG): pending open/unknown lebih tua dari ini = log FATAL
    // eskalasi operator tiap reconcile. Flatten keselamatan tidak pernah
    // menunggu ambang ini; order normal tetap diblokir selama open.
    pendingOpenAlertMinutes: num(env, 'PREDICTED_PENDING_OPEN_ALERT_MINUTES', 60, { min: 5, max: 1440, integer: true }),

    // Reject beruntun circuit breaker: sesudah sekian reject definitif
    // berurutan tanpa satu pun fill, bot berhenti menembak order baru
    // (reconcile + flatten keselamatan tetap jalan).
    rejectBreakerThreshold: num(env, 'PREDICTED_REJECT_BREAKER_THRESHOLD', 6, { min: 2, max: 50, integer: true }),

    // Hanya simulasi dry-run. Paper asli mulai $100.000 (account terverifikasi
    // koordinator pada agent lama; agent fresh wajib dicek ulang pos utama).
    simEquityUsd: num(env, 'PREDICTED_SIM_EQUITY_USD', 100000, { min: 100, max: 10_000_000 }),

    maxRetries: num(env, 'PREDICTED_MAX_RETRIES', 3, { min: 0, max: 5, integer: true }),
    retryBaseMs: num(env, 'PREDICTED_RETRY_BASE_MS', 500, { min: 0, max: 60_000, integer: true }),

    stateFile: env.PREDICTED_STATE_FILE || join(projectDir, 'state.json'),
    killFile: env.PREDICTED_KILL_FILE || join(projectDir, 'KILL'),
    lockFile: env.PREDICTED_LOCK_FILE || join(projectDir, 'bot.lock'),
    killSwitch,
  };

  // Slot wajib membagi split 12 jam persis: slot tidak boleh menyeberangi
  // batas split 00:00Z (mis. 50m ditolak). Pace multi-order menutup
  // rebalance besar (180m/360m) agar min fills tetap tercapai (QC-14).
  if (720 % cfg.rebalanceMinutes !== 0) {
    throw new Error(
      `PREDICTED_REBALANCE_MINUTES=${cfg.rebalanceMinutes} tidak membagi split 720 menit — ` +
      'slot akan menyeberangi batas split, ditolak',
    );
  }
  if (cfg.priceSampleMinutes > cfg.rebalanceMinutes && cfg.rebalanceMinutes < 15) {
    throw new Error('PREDICTED_PRICE_SAMPLE_MINUTES terlalu besar untuk rebalance kecil');
  }
  if (cfg.minGrossExposure > cfg.maxGrossExposure) {
    throw new Error('minGrossExposure > maxGrossExposure');
  }
  if (cfg.defaultExposure < cfg.minGrossExposure || cfg.defaultExposure > cfg.maxGrossExposure) {
    throw new Error('defaultExposure di luar [minGrossExposure, maxGrossExposure]');
  }
  if (cfg.perSymbolCap * cfg.symbols.length < cfg.minGrossExposure) {
    throw new Error('perSymbolCap x jumlah simbol < minGrossExposure: target tidak tercapai');
  }
  if (cfg.minOrderFrac > cfg.perSymbolCap) {
    throw new Error('minOrderFrac > perSymbolCap: pace order tidak muat di cap simbol');
  }
  if (cfg.drawdownReduce >= cfg.drawdownStop) {
    throw new Error('drawdownReduce harus < drawdownStop');
  }
  // R6: cap order wajib menampung order pace min pada equity acuan, kalau
  // tidak tiap tick throw / pace mustahil. Order alami di atas cap di-clamp
  // strategy, jadi cap $1.000 sah; cap di bawah min-order tidak.
  const minOrderUsdRef = cfg.minOrderFrac * cfg.simEquityUsd;
  if (cfg.maxOrderNotionalUsd < minOrderUsdRef) {
    throw new Error(
      `PREDICTED_MAX_ORDER_NOTIONAL_USD=${cfg.maxOrderNotionalUsd} di bawah order ` +
      `pace min $${minOrderUsdRef.toFixed(2)} (minOrderFrac x simEquity) — ditolak, ` +
      'naikkan cap atau turunkan PREDICTED_MIN_ORDER_FRAC',
    );
  }
  return cfg;
}

export function redactedSummary(cfg) {
  return {
    mode: cfg.live ? 'LIVE' : 'DRY-RUN',
    slug: cfg.race.slug,
    symbols: cfg.symbols,
    commit8: cfg.commit8,
    commit8IsPlaceholder: cfg.commit8IsPlaceholder,
    tagPrefix: `mf1.${cfg.commit8}.`,
    rebalanceMinutes: cfg.rebalanceMinutes,
    maxGrossExposure: cfg.maxGrossExposure,
    perSymbolCap: cfg.perSymbolCap,
    turnoverCapPerRebalance: cfg.turnoverCapPerRebalance,
    turnoverCapRace: cfg.turnoverCapRace,
    targetFillsPerSplit: cfg.targetFillsPerSplit,
    helperPath: cfg.helperPath,
    krakenBaseUrl: cfg.krakenBaseUrl,
    // Sengaja tidak ada field key apa pun: bot tidak memegang key.
  };
}
