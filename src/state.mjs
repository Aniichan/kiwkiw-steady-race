// State persisten bot: satu file JSON, ditulis atomik.
//
// Isi yang dijaga di sini adalah hal-hal yang tidak boleh hilang atau
// ter-reset diam-diam di tengah race:
//   - nextOrderN: nomor tag berikutnya. Reset = tag dobel = order
//     ditolak / tagging race rusak.
//   - pending: journal order yang sudah dialokasikan tapi belum
//     terkonfirmasi ack venue. Ditulis SEBELUM order dikirim.
//   - fills per split: bahan keputusan pace.
//   - turnover harian, peak equity, holdings, sampel harga.
//
// State rusak tidak pernah "diperbaiki" dengan reset senyap. File rusak
// dibackup, lalu tombstone persisten ditulis menggantikannya; bot
// menolak live sampai operator mereset secara eksplisit sesudah
// memeriksa orders/fills asli di venue.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { SYMBOLS, parseClientTag } from './client.mjs';

export const STATE_VERSION = 1;
export const MAX_PRICE_SAMPLES = 600;
export const MAX_HISTORY = 200;

export class StateError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'StateError';
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export class CorruptStateError extends StateError {
  constructor(message, backupPath) {
    super(message);
    this.backupPath = backupPath ?? null;
    this.tombstone = true;
  }
}

export function defaultState(nowMs = Date.now()) {
  return {
    version: STATE_VERSION,
    createdAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    nextOrderN: 1,
    placedOrders: 0,
    totalFills: 0,
    fillsBySplit: {},
    pending: [],
    holdings: {},
    lastPrices: {},
    priceSamples: [],
    turnoverByDay: {},
    peakEquity: null,
    halted: false,
    haltReason: null,
    consecutiveRejects: 0,
    paceCursor: 0,
    lastTickAt: null,
    recoveredFromCorrupt: false,
    history: [],
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkNonNegativeInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new StateError(`state.${field} harus integer >= 0, diterima: ${JSON.stringify(value)}`);
  }
}

function checkNumberMap(value, field, { allowNegative = false } = {}) {
  if (!isPlainObject(value)) {
    throw new StateError(`state.${field} harus object, diterima: ${typeof value}`);
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!Number.isFinite(entry) || (!allowNegative && entry < 0)) {
      throw new StateError(`state.${field}.${key} tidak valid: ${JSON.stringify(entry)}`);
    }
  }
}

// Validasi struktural penuh. Apa pun yang menyimpang = korup. Lebih baik
// berhenti dan minta operator melihat daripada menebak-nebak isi state
// yang menentukan nomor tag dan journal order.
export function validateState(state) {
  if (!isPlainObject(state)) throw new StateError('state bukan object');
  if (state.version !== STATE_VERSION) {
    throw new StateError(`state.version tidak dikenal: ${JSON.stringify(state.version)}`);
  }
  if (!Number.isSafeInteger(state.nextOrderN) || state.nextOrderN < 1) {
    throw new StateError(`state.nextOrderN harus integer >= 1: ${JSON.stringify(state.nextOrderN)}`);
  }
  checkNonNegativeInt(state.placedOrders, 'placedOrders');
  checkNonNegativeInt(state.totalFills, 'totalFills');
  checkNonNegativeInt(state.consecutiveRejects, 'consecutiveRejects');
  checkNonNegativeInt(state.paceCursor, 'paceCursor');
  if (state.totalFills > state.placedOrders) {
    throw new StateError(
      `state.totalFills (${state.totalFills}) melebihi placedOrders (${state.placedOrders})`,
    );
  }
  checkNumberMap(state.fillsBySplit, 'fillsBySplit');
  for (const [key, count] of Object.entries(state.fillsBySplit)) {
    if (!Number.isSafeInteger(count)) {
      throw new StateError(`state.fillsBySplit.${key} harus integer: ${count}`);
    }
  }
  checkNumberMap(state.holdings, 'holdings', { allowNegative: true });
  for (const symbol of Object.keys(state.holdings)) {
    if (!SYMBOLS.includes(symbol)) {
      throw new StateError(`state.holdings berisi simbol asing: ${symbol}`);
    }
  }
  checkNumberMap(state.lastPrices, 'lastPrices');
  checkNumberMap(state.turnoverByDay, 'turnoverByDay');
  if (!Array.isArray(state.pending)) throw new StateError('state.pending harus array');
  const seenTags = new Set();
  for (const entry of state.pending) {
    validatePendingEntry(entry);
    if (seenTags.has(entry.clientOrderId)) {
      throw new StateError(`state.pending duplikat clientOrderId: ${entry.clientOrderId}`);
    }
    seenTags.add(entry.clientOrderId);
    const parsed = parseClientTag(entry.clientOrderId);
    if (parsed && parsed.n >= state.nextOrderN) {
      throw new StateError(
        `pending ${entry.clientOrderId} punya n >= nextOrderN ${state.nextOrderN}: `
        + 'alokasi nomor tidak konsisten',
      );
    }
  }
  if (!Array.isArray(state.priceSamples)) throw new StateError('state.priceSamples harus array');
  for (const sample of state.priceSamples) {
    if (!isPlainObject(sample) || !Number.isFinite(sample.t)
        || !SYMBOLS.includes(sample.symbol)
        || !Number.isFinite(sample.price) || sample.price <= 0) {
      throw new StateError(`sampel harga rusak: ${JSON.stringify(sample)}`);
    }
  }
  if (state.peakEquity !== null
      && (!Number.isFinite(state.peakEquity) || state.peakEquity <= 0)) {
    throw new StateError(`state.peakEquity tidak valid: ${JSON.stringify(state.peakEquity)}`);
  }
  if (typeof state.halted !== 'boolean') throw new StateError('state.halted harus boolean');
  if (typeof state.recoveredFromCorrupt !== 'boolean') {
    throw new StateError('state.recoveredFromCorrupt harus boolean');
  }
  if (!Array.isArray(state.history)) throw new StateError('state.history harus array');
  return state;
}

export function validatePendingEntry(entry) {
  if (!isPlainObject(entry)) throw new StateError('entri pending bukan object');
  if (!parseClientTag(entry.clientOrderId)) {
    throw new StateError(`pending clientOrderId bukan tag valid: ${JSON.stringify(entry.clientOrderId)}`);
  }
  if (!SYMBOLS.includes(entry.symbol)) {
    throw new StateError(`pending simbol asing: ${JSON.stringify(entry.symbol)}`);
  }
  if (entry.side !== 'buy' && entry.side !== 'sell') {
    throw new StateError(`pending side tidak valid: ${JSON.stringify(entry.side)}`);
  }
  if (!Number.isFinite(entry.notionalUsd) || entry.notionalUsd < 0) {
    throw new StateError(`pending notionalUsd tidak valid: ${JSON.stringify(entry.notionalUsd)}`);
  }
  if (typeof entry.journaledAt !== 'string' || Number.isNaN(Date.parse(entry.journaledAt))) {
    throw new StateError(`pending journaledAt tidak valid: ${JSON.stringify(entry.journaledAt)}`);
  }
  if (!isPlainObject(entry.payload)) throw new StateError('pending payload harus object');
  return entry;
}

// Tulis atomik: tulis file temp di folder yang sama lalu rename.
// Rename dalam satu filesystem bersifat atomik, jadi pembaca tidak
// pernah melihat JSON setengah tertulis walau proses mati di tengah.
export async function saveState(statePath, state, nowMs = Date.now()) {
  validateState(state);
  state.updatedAt = new Date(nowMs).toISOString();
  await mkdir(dirname(statePath), { recursive: true });
  const tempPath = `${statePath}.tmp-${process.pid}`;
  await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tempPath, statePath);
  return state;
}

// Muat state. File belum ada = state baru (run pertama). File ada tapi
// rusak = backup + tombstone + CorruptStateError. Tombstone adalah
// state valid berbentuk default dengan recoveredFromCorrupt=true dan
// nextOrderN dipertahankan semaksimal mungkin dari file rusak, supaya
// run berikutnya tetap menolak live alih-alih mulai dari nol.
export async function loadState(statePath, { nowMs = Date.now() } = {}) {
  let text;
  try {
    text = await readFile(statePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const fresh = defaultState(nowMs);
      await saveState(statePath, fresh, nowMs);
      return { state: fresh, created: true };
    }
    throw err;
  }
  try {
    const parsed = JSON.parse(text);
    validateState(parsed);
    return { state: parsed, created: false };
  } catch (err) {
    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
    const backupPath = `${statePath}.corrupt-${stamp}`;
    await writeFile(backupPath, text, { mode: 0o600 }).catch(() => {});
    const tombstone = defaultState(nowMs);
    tombstone.recoveredFromCorrupt = true;
    tombstone.halted = true;
    tombstone.haltReason = `state korup: ${err.message}`;
    // Selamatkan nextOrderN kalau masih terbaca dari JSON rusak sebagian:
    // nomor tag tidak boleh mundur.
    const salvaged = salvageNextOrderN(text);
    if (salvaged !== null) tombstone.nextOrderN = salvaged;
    await saveState(statePath, tombstone, nowMs).catch(() => {});
    throw new CorruptStateError(
      `state di ${statePath} korup (${err.message}). Backup: ${backupPath}. `
      + 'Tombstone ditulis; live ditolak sampai operator mereset eksplisit '
      + 'sesudah memeriksa orders/fills venue.',
      backupPath,
    );
  }
}

export function salvageNextOrderN(text) {
  const match = /"nextOrderN"\s*:\s*([0-9]+)/.exec(String(text));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

// ---------------------------------------------------------- mutasi state
// Fungsi-fungsi kecil di bawah adalah satu-satunya jalur mengubah
// penghitung kritis, supaya aturan monoton/anti-dobel terpusat.

export function allocateOrderNumber(state) {
  const n = state.nextOrderN;
  state.nextOrderN = n + 1;
  state.placedOrders += 1;
  return n;
}

export function journalPending(state, entry) {
  validatePendingEntry(entry);
  if (state.pending.some((item) => item.clientOrderId === entry.clientOrderId)) {
    throw new StateError(`pending ${entry.clientOrderId} sudah ter-journal; menolak dobel`);
  }
  state.pending.push(entry);
  return entry;
}

export function removePending(state, clientOrderId) {
  const before = state.pending.length;
  state.pending = state.pending.filter((item) => item.clientOrderId !== clientOrderId);
  return state.pending.length !== before;
}

export function recordFill(state, splitKey) {
  state.totalFills += 1;
  state.fillsBySplit[splitKey] = (state.fillsBySplit[splitKey] ?? 0) + 1;
  state.consecutiveRejects = 0;
  return state.fillsBySplit[splitKey];
}

export function recordReject(state) {
  state.consecutiveRejects += 1;
  return state.consecutiveRejects;
}

export function addTurnover(state, dayKey, notionalUsd) {
  if (!Number.isFinite(notionalUsd) || notionalUsd < 0) {
    throw new StateError(`turnover tidak valid: ${notionalUsd}`);
  }
  state.turnoverByDay[dayKey] = (state.turnoverByDay[dayKey] ?? 0) + notionalUsd;
  return state.turnoverByDay[dayKey];
}

export function turnoverOn(state, dayKey) {
  return state.turnoverByDay[dayKey] ?? 0;
}

// Sampel harga buat volatilitas: maksimal satu sampel per simbol per
// 10 menit, daftar dipangkas dari yang tertua.
export function recordPriceSamples(state, prices, nowMs, minGapMs = 10 * 60_000) {
  let added = 0;
  for (const [symbol, price] of Object.entries(prices)) {
    if (!SYMBOLS.includes(symbol) || !Number.isFinite(price) || price <= 0) continue;
    state.lastPrices[symbol] = price;
    const last = [...state.priceSamples].reverse().find((s) => s.symbol === symbol);
    if (last && nowMs - last.t < minGapMs) continue;
    state.priceSamples.push({ t: nowMs, symbol, price });
    added += 1;
  }
  if (state.priceSamples.length > MAX_PRICE_SAMPLES) {
    state.priceSamples = state.priceSamples.slice(-MAX_PRICE_SAMPLES);
  }
  return added;
}

export function pushHistory(state, event, nowMs = Date.now()) {
  state.history.push({ t: new Date(nowMs).toISOString(), ...event });
  if (state.history.length > MAX_HISTORY) {
    state.history = state.history.slice(-MAX_HISTORY);
  }
}

export function updatePeakEquity(state, equity) {
  if (!Number.isFinite(equity) || equity <= 0) return state.peakEquity;
  if (state.peakEquity === null || equity > state.peakEquity) {
    state.peakEquity = equity;
  }
  return state.peakEquity;
}

export function drawdownFraction(state, equity) {
  if (!state.peakEquity || !Number.isFinite(equity)) return 0;
  return Math.max(0, (state.peakEquity - equity) / state.peakEquity);
}
