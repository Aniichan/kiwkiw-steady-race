// State persisten buat restart aman di tengah race 24 jam.
// Tulis atomik (tmp + fsync + rename + fsync dir). Isi kritis:
// - processedSlots: slot rebalance yang sudah direncanakan (restart tidak
//   merencanakan ulang slot sama -> tidak ada order ekonomi dobel).
// - nextOrderN + commit8: nomor tag mf1.<commit8>.<n> naik persisten, tidak
//   pernah dipakai ulang sesudah restart. Live juga menyelaraskan nextOrderN
//   dari orders venue tiap tick (jaga-jaga state hilang).
// - pendingOrders: journal payload yang sudah dialokasikan tapi respons venue
//   belum definitif. Restart mengirim ulang payload+id SAMA persis (idempotent
//   venue) atau mengenalinya di orders venue — tidak pernah id baru untuk
//   order yang sama. Payload divalidasi ulang sebelum kirim ulang (bot.mjs).
// - priceHistory: sampel harga Kraken {t, price} buat vol terealisasi.
// State rusak — termasuk JSON valid tapi tipe field rusak (QC-06) — dibackup
// + ditandai corrupt; live ditolak sesudahnya (bot.mjs) karena
// nextOrderN/fills lokal tidak bisa dipercaya lagi. nextOrderN TIDAK pernah
// di-reset diam-diam ke 1. R1 (QC-ULANG): loadState menulis TOMBSTONE
// persisten (state segar recoveredFromCorrupt=true) secara atomik sebelum
// kembali, jadi cron berikut tetap menolak live — bukan bypass karena file
// state sudah ter-rename ke backup. Live hanya jalan lagi sesudah operator
// reset eksplisit: stop cron, cek orders/fills venue, lalu hapus/ganti
// tombstone state.json manual (atau pulihkan nextOrderN/fills dari venue +
// set recoveredFromCorrupt=false manual). Bot tidak pernah membersihkan
// flag itu sendiri.

import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

export function defaultState(simEquityUsd = 100000) {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    processedSlots: [],
    fillsBySplit: { 1: 0, 2: 0 },
    ordersPlaced: 0,
    ordersTagged: 0,
    ordersFailed: 0,
    turnoverNotionalUsd: 0,
    peakEquity: null,
    halted: false,
    haltReason: null,
    recoveredFromCorrupt: false,
    corruptBackup: null,
    // Tagging race.
    commit8: null,
    nextOrderN: 1,
    pendingOrders: [],
    quarantinedOrders: [],
    // Reject beruntun circuit breaker.
    rejectStreak: 0,
    rejectBreaker: false,
    lastFlattenSlot: null,
    // Sampel harga buat vol + tersangka bad-print feed.
    priceHistory: {},
    lastPriceSampleMs: 0,
    feedSuspect: null,
    // Simulasi dry-run saja; live membaca posisi/equity dari akun.
    sim: { cashUsd: simEquityUsd, positions: {} },
    history: [],
  };
}

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Field kritis wajib ada di file state yang sudah ada (bukan state baru). */
export const CRITICAL_STATE_FIELDS = Object.freeze([
  'processedSlots', 'fillsBySplit', 'ordersPlaced', 'ordersTagged',
  'ordersFailed', 'turnoverNotionalUsd', 'nextOrderN', 'pendingOrders',
]);

/**
 * Validasi skema state ketat (QC-06 + R5/cheap QC-ULANG). Field kritis
 * wajib ada di state non-baru (file ada tapi {version:1} saja = reset
 * diam-diam, ditolak sebagai corrupt); field yang ada wajib tipe benar;
 * field non-kritis baru yang belum ada di state lama diisi default.
 * Konsistensi: fills total <= ordersPlaced, pending clientOrderId unik
 * (duplikat = corrupt, R5), processedSlots unik. Melempar Error dengan
 * nama field bila rusak — pemanggil menandainya corrupt + tombstone.
 */
export function validateState(parsed) {
  if (!isPlainObject(parsed)) throw new Error('state bukan objek JSON');
  if (parsed.version !== 1) throw new Error(`versi state tidak dikenal: ${parsed.version}`);
  for (const f of CRITICAL_STATE_FIELDS) {
    if (!(f in parsed) || parsed[f] === undefined) {
      throw new Error(`field state kritis ${f} hilang (state minimal/reset diam-diam ditolak)`);
    }
  }
  const bad = (field, want) => {
    throw new Error(`field state ${field} rusak (wajib ${want}, dapat ${JSON.stringify(parsed[field])?.slice(0, 80)})`);
  };
  const check = (field, ok, want) => {
    if (field in parsed && parsed[field] !== undefined && !ok(parsed[field])) bad(field, want);
  };

  check('createdAt', (v) => typeof v === 'string', 'string');
  check('processedSlots', (v) => Array.isArray(v) && v.every(isNonNegInt), 'array integer >=0');
  check('fillsBySplit', (v) => isPlainObject(v) &&
    Object.entries(v).every(([k, val]) => ['1', '2'].includes(k) && isNonNegInt(val)),
  'objek {1:int>=0, 2:int>=0}');
  for (const f of ['ordersPlaced', 'ordersTagged', 'ordersFailed', 'rejectStreak']) {
    check(f, isNonNegInt, 'integer >=0');
  }
  if (isNonNegInt(parsed.ordersPlaced) && isNonNegInt(parsed.ordersTagged) &&
      parsed.ordersTagged > parsed.ordersPlaced) {
    bad('ordersTagged', '<= ordersPlaced');
  }
  check('turnoverNotionalUsd', (v) => isFiniteNum(v) && v >= 0, 'angka >=0');
  check('peakEquity', (v) => v === null || (isFiniteNum(v) && v > 0), 'null atau angka >0');
  check('halted', (v) => typeof v === 'boolean', 'boolean');
  check('rejectBreaker', (v) => typeof v === 'boolean', 'boolean');
  check('recoveredFromCorrupt', (v) => typeof v === 'boolean', 'boolean');
  check('corruptBackup', (v) => v === null || typeof v === 'string', 'null atau string');
  check('haltReason', (v) => v === null || typeof v === 'string', 'null atau string');
  check('commit8', (v) => v === null || /^[0-9a-f]{8}$/.test(v), 'null atau 8 hex');
  check('nextOrderN', (v) => Number.isInteger(v) && v >= 1, 'integer >=1');
  check('pendingOrders', (v) => Array.isArray(v) && v.every(
    (e) => isPlainObject(e) && typeof e.clientOrderId === 'string' && e.clientOrderId.length > 0,
  ), 'array entri journal ber-clientOrderId');
  check('quarantinedOrders', (v) => Array.isArray(v) && v.every(isPlainObject), 'array objek');
  check('lastFlattenSlot', (v) => v === null || isNonNegInt(v), 'null atau integer >=0');
  check('priceHistory', (v) => isPlainObject(v) && Object.values(v).every(
    (arr) => Array.isArray(arr) && arr.every((s) =>
      (isFiniteNum(s) && s > 0) ||
      (isPlainObject(s) && isFiniteNum(s.t) && s.t >= 0 && isFiniteNum(s.price) && s.price > 0)),
  ), 'objek simbol -> array sampel {t,price}');
  check('lastPriceSampleMs', (v) => isFiniteNum(v) && v >= 0, 'angka >=0');
  check('feedSuspect', (v) => v === null || (isPlainObject(v) &&
    Object.values(v).every((s) => isPlainObject(s) && isFiniteNum(s.price) && s.price > 0 && isFiniteNum(s.at))),
  'null atau objek tersangka harga');
  check('sim', (v) => isPlainObject(v) &&
    (v.cashUsd === undefined || isFiniteNum(v.cashUsd)) &&
    (v.positions === undefined || (isPlainObject(v.positions) &&
      Object.values(v.positions).every((q) => isFiniteNum(q) && q >= 0))),
  'objek {cashUsd, positions>=0}');
  check('history', (v) => Array.isArray(v) && v.every(isPlainObject), 'array objek');

  // Konsistensi antar-field (tipe-valid tapi mustahil = korup/merge manual).
  if (Array.isArray(parsed.processedSlots) &&
      new Set(parsed.processedSlots).size !== parsed.processedSlots.length) {
    bad('processedSlots', 'unik tanpa duplikat');
  }
  if (isPlainObject(parsed.fillsBySplit) && isNonNegInt(parsed.ordersPlaced)) {
    const fillsTotal = (parsed.fillsBySplit[1] || 0) + (parsed.fillsBySplit[2] || 0);
    if (fillsTotal > parsed.ordersPlaced) {
      bad('fillsBySplit', `total fills <= ordersPlaced (${fillsTotal} > ${parsed.ordersPlaced})`);
    }
  }
  if (isNonNegInt(parsed.ordersPlaced) && parsed.ordersPlaced > 0 &&
      !(typeof parsed.commit8 === 'string' && /^[0-9a-f]{8}$/.test(parsed.commit8))) {
    bad('commit8', '8 hex wajib ada sesudah ordersPlaced > 0');
  }
  if (Array.isArray(parsed.pendingOrders)) {
    const seen = new Set();
    for (const e of parsed.pendingOrders) {
      if (isPlainObject(e) && typeof e.clientOrderId === 'string') {
        if (seen.has(e.clientOrderId)) {
          bad('pendingOrders', `clientOrderId unik (duplikat ${e.clientOrderId} = corrupt, R5)`);
        }
        seen.add(e.clientOrderId);
      }
    }
  }
  return parsed;
}

export function loadState(file, simEquityUsd = 100000) {
  if (!existsSync(file)) return defaultState(simEquityUsd);
  try {
    const parsed = validateState(JSON.parse(readFileSync(file, 'utf8')));
    const base = defaultState(simEquityUsd);
    const state = {
      ...base,
      ...parsed,
      fillsBySplit: { 1: 0, 2: 0, ...(parsed.fillsBySplit || {}) },
      sim: { ...base.sim, ...(parsed.sim || {}) },
    };
    // nextOrderN tidak pernah mundur melewati n yang sudah di-journal:
    // naikkan bila perlu (aman), jangan pernah reset ke 1 (QC-06).
    for (const entry of state.pendingOrders) {
      const m = /^mf1\.[0-9a-f]{8}\.([1-9][0-9]*)$/.exec(entry.clientOrderId);
      if (m && Number(m[1]) >= state.nextOrderN) state.nextOrderN = Number(m[1]) + 1;
    }
    return state;
  } catch (err) {
    const backup = `${file}.corrupt-${Date.now()}`;
    renameSync(file, backup);
    const fresh = defaultState(simEquityUsd);
    fresh.recoveredFromCorrupt = true;
    fresh.corruptBackup = backup;
    fresh.haltReason =
      `state rusak (${err.message}), backup: ${backup}. TOMBSTONE: live ditolak ` +
      'selamanya sampai operator reset eksplisit (stop cron, cek orders/fills ' +
      'venue, hapus/ganti state.json manual atau pulihkan nextOrderN/fills + ' +
      'recoveredFromCorrupt=false manual).';
    try {
      // R1: tombstone persisten atomik SEBELUM kembali — cron berikut
      // membaca recoveredFromCorrupt=true dan tetap menolak live.
      saveState(file, fresh);
    } catch (writeErr) {
      // Gagal menulis tombstone: kembalikan file korup ke tempatnya agar
      // load berikut tetap mendeteksi corrupt (bukan fresh diam-diam).
      try { renameSync(backup, file); } catch { /* backup tetap ada */ }
      throw new Error(
        `state rusak (${err.message}) dan tombstone gagal ditulis: ${writeErr.message}`,
      );
    }
    return fresh;
  }
}

export function saveState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, JSON.stringify(state, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  // Fsync direktori agar rename ikut awet sesudah crash VM (best effort).
  try {
    const dfd = openSync(dirname(file), 'r');
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch { /* filesystem tidak mendukung fsync dir — abaikan */ }
}

export function pushHistory(state, entry, cap = 200) {
  if (!Array.isArray(state.history)) state.history = [];
  state.history.push({ at: new Date().toISOString(), ...entry });
  if (state.history.length > cap) state.history.splice(0, state.history.length - cap);
}

/** Sampel harga {t, price}; cap per simbol. Format lama (angka) dimigrasi. */
export function pushPrice(state, symbol, price, nowMs = Date.now(), cap = 200) {
  if (!isPlainObject(state.priceHistory)) state.priceHistory = {};
  if (!Array.isArray(state.priceHistory[symbol])) state.priceHistory[symbol] = [];
  const arr = state.priceHistory[symbol];
  arr.push({ t: nowMs, price });
  if (arr.length > cap) arr.splice(0, arr.length - cap);
}

/** Normalisasi sampel lama (angka polos) / baru ({t,price}) -> [{t,price}]. */
export function priceSamples(state, symbol) {
  const arr = state.priceHistory?.[symbol] || [];
  if (!Array.isArray(arr)) return [];
  return arr
    .map((s) => (typeof s === 'number' ? { t: 0, price: s } : s))
    .filter((s) => s && s.price > 0);
}
