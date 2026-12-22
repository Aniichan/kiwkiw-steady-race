// Konfigurasi bot race: satu tempat membaca env, semua nilai divalidasi
// di sini supaya modul lain menerima angka yang sudah pasti masuk akal.
// Prinsipnya gagal keras di awal: typo cron harus berhenti dengan pesan
// jelas, bukan diam-diam berubah jadi perilaku lain di tengah race.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ConfigError,
  DEFAULT_HELPER_PATH,
  SYMBOLS,
  assertNoEnvKey,
  parseStrictFlag,
  validateCommit8,
} from './client.mjs';

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Commit final yang ditag ke order race. Bisa dioverride env kalau commit
// berganti sebelum race mulai; sesudah order pertama, jangan diganti.
export const DEFAULT_COMMIT8 = 'adfb00e3';

function parseNumber(env, name, fallback, { min, max, integer = false } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new ConfigError(`${name} harus angka, diterima: ${JSON.stringify(raw)}`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new ConfigError(`${name} harus integer, diterima: ${JSON.stringify(raw)}`);
  }
  if (min !== undefined && value < min) {
    throw new ConfigError(`${name} minimal ${min}, diterima: ${value}`);
  }
  if (max !== undefined && value > max) {
    throw new ConfigError(`${name} maksimal ${max}, diterima: ${value}`);
  }
  return value;
}

function parseSymbols(env) {
  const raw = env.PREDICTED_SYMBOLS;
  if (raw === undefined || raw.trim() === '') return [...SYMBOLS];
  const symbols = raw.split(',').map((part) => part.trim()).filter(Boolean);
  if (symbols.length === 0) {
    throw new ConfigError('PREDICTED_SYMBOLS kosong sesudah di-parse');
  }
  for (const symbol of symbols) {
    if (!SYMBOLS.includes(symbol)) {
      throw new ConfigError(
        `PREDICTED_SYMBOLS berisi simbol di luar whitelist ${SYMBOLS.join('/')}: ${symbol}`,
      );
    }
  }
  if (new Set(symbols).size !== symbols.length) {
    throw new ConfigError(`PREDICTED_SYMBOLS berisi duplikat: ${raw}`);
  }
  return symbols;
}

function parseInstant(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new ConfigError(`${name} bukan tanggal ISO valid: ${JSON.stringify(raw)}`);
  }
  return ms;
}

export function loadConfig(env = process.env, overrides = {}) {
  assertNoEnvKey(env);

  const live = overrides.live ?? parseStrictFlag(env.PREDICTED_LIVE, 'PREDICTED_LIVE');
  const kill = overrides.kill ?? parseStrictFlag(env.PREDICTED_KILL, 'PREDICTED_KILL');
  const commit8 = validateCommit8(
    overrides.commit8 ?? env.PREDICTED_COMMIT8 ?? DEFAULT_COMMIT8,
  );
  if (live && commit8 === '00000000') {
    throw new ConfigError('commit8 placeholder 00000000 tidak boleh dipakai live');
  }

  const workDir = resolve(overrides.workDir ?? env.PREDICTED_WORK_DIR ?? PROJECT_ROOT);
  const statePath = resolve(
    overrides.statePath ?? env.PREDICTED_STATE_FILE ?? join(workDir, 'state.json'),
  );
  const killPath = resolve(
    overrides.killPath ?? env.PREDICTED_KILL_FILE ?? join(workDir, 'KILL'),
  );
  const lockPath = resolve(
    overrides.lockPath ?? env.PREDICTED_LOCK_FILE ?? join(workDir, 'bot.lock'),
  );

  const raceStartMs = overrides.raceStartMs ?? parseInstant(env, 'PREDICTED_RACE_START');
  const raceEndMs = overrides.raceEndMs ?? parseInstant(env, 'PREDICTED_RACE_END');
  if (raceStartMs !== null && raceEndMs !== null && raceEndMs <= raceStartMs) {
    throw new ConfigError('PREDICTED_RACE_END harus sesudah PREDICTED_RACE_START');
  }

  const config = {
    live,
    kill,
    commit8,
    workDir,
    statePath,
    killPath,
    lockPath,
    symbols: overrides.symbols ?? parseSymbols(env),
    helperPath: overrides.helperPath ?? env.PREDICTED_HELPER ?? DEFAULT_HELPER_PATH,
    pythonPath: overrides.pythonPath ?? env.PREDICTED_PYTHON ?? 'python3',
    krakenBaseUrl: (overrides.krakenBaseUrl ?? env.PREDICTED_KRAKEN_BASE_URL
      ?? 'https://api.kraken.com').replace(/\/+$/, ''),
    helperTimeoutMs: parseNumber(env, 'PREDICTED_HELPER_TIMEOUT_MS', 20_000, { min: 1_000 }),
    feedTimeoutMs: parseNumber(env, 'PREDICTED_FEED_TIMEOUT_MS', 10_000, { min: 1_000 }),
    simEquityUsd: parseNumber(env, 'PREDICTED_SIM_EQUITY_USD', 100_000, { min: 1 }),

    // Strategi: exposure gross ditargetkan dari volatilitas, di-clamp
    // 5-20% equity. Di luar rentang itu tesis race-nya berubah total,
    // jadi config yang mencoba keluar rentang ditolak, bukan di-clamp
    // diam-diam.
    targetVolDaily: parseNumber(env, 'PREDICTED_TARGET_VOL_DAILY', 0.006, { min: 0.0001, max: 0.05 }),
    minExposure: parseNumber(env, 'PREDICTED_MIN_EXPOSURE', 0.05, { min: 0.05, max: 0.2 }),
    maxExposure: parseNumber(env, 'PREDICTED_MAX_EXPOSURE', 0.20, { min: 0.05, max: 0.2 }),
    defaultExposure: parseNumber(env, 'PREDICTED_DEFAULT_EXPOSURE', 0.12, { min: 0.05, max: 0.2 }),
    perSymbolCap: parseNumber(env, 'PREDICTED_PER_SYMBOL_CAP', 0.08, { min: 0.01, max: 0.2 }),
    deadband: parseNumber(env, 'PREDICTED_DEADBAND', 0.01, { min: 0, max: 0.1 }),

    // Turnover: cap per rebalance dan per hari (hari WIB). Low-turnover
    // adalah inti strategi, jadi cap ini pagar keras, bukan saran.
    maxTurnoverPerTick: parseNumber(env, 'PREDICTED_MAX_TURNOVER_TICK', 0.08, { min: 0.001, max: 1 }),
    maxTurnoverPerDay: parseNumber(env, 'PREDICTED_MAX_TURNOVER_DAY', 0.35, { min: 0.001, max: 2 }),
    minNotionalUsd: parseNumber(env, 'PREDICTED_MIN_NOTIONAL_USD', 100, { min: 1 }),
    maxOrderNotionalUsd: parseNumber(env, 'PREDICTED_MAX_ORDER_NOTIONAL_USD', 25_000, { min: 1 }),
    paceNotionalUsd: parseNumber(env, 'PREDICTED_PACE_NOTIONAL_USD', 400, { min: 1 }),

    // Pace fills: gerbang race minta >=5 fills per split 12 jam dan
    // >=10 total. Target internal 6/split memberi buffer satu fill
    // gagal tanpa langsung terancam gerbang.
    targetFillsPerSplit: parseNumber(env, 'PREDICTED_TARGET_FILLS_PER_SPLIT', 6, { min: 5, max: 50, integer: true }),
    minFillsPerSplit: 5,
    minFillsTotal: 10,

    // Drawdown dari peak equity: separuh exposure di 2%, flatten+halt
    // di 3,5%. MPPM gamma=10 menghukum varians; melindungi modal lebih
    // penting daripada mengejar exposure sesudah luka.
    drawdownHalveAt: parseNumber(env, 'PREDICTED_DRAWDOWN_HALVE', 0.02, { min: 0.001, max: 0.5 }),
    drawdownFlattenAt: parseNumber(env, 'PREDICTED_DRAWDOWN_FLATTEN', 0.035, { min: 0.001, max: 0.5 }),
    rejectBreakerThreshold: parseNumber(
      env, 'PREDICTED_REJECT_BREAKER_THRESHOLD', 6, { min: 1, max: 100, integer: true },
    ),
    raceStartMs,
    raceEndMs,
  };

  if (config.minExposure > config.maxExposure) {
    throw new ConfigError('PREDICTED_MIN_EXPOSURE tidak boleh di atas PREDICTED_MAX_EXPOSURE');
  }
  if (config.defaultExposure < config.minExposure
      || config.defaultExposure > config.maxExposure) {
    throw new ConfigError('PREDICTED_DEFAULT_EXPOSURE harus di dalam rentang min-max exposure');
  }
  if (config.drawdownFlattenAt <= config.drawdownHalveAt) {
    throw new ConfigError('ambang flatten drawdown harus di atas ambang halve');
  }
  if (config.paceNotionalUsd > config.maxOrderNotionalUsd) {
    throw new ConfigError('PREDICTED_PACE_NOTIONAL_USD melebihi cap satu order');
  }
  return Object.freeze(config);
}

export function describeConfig(config) {
  return [
    `mode=${config.live ? 'LIVE' : 'dry-run'}`,
    `commit8=${config.commit8}`,
    `simbol=${config.symbols.join(',')}`,
    `exposure=${config.minExposure}-${config.maxExposure}`,
    `targetFills/split=${config.targetFillsPerSplit}`,
    `state=${config.statePath}`,
  ].join(' ');
}
