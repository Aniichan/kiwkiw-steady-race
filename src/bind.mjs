// Bind PREDICTED.json (entry_link check make.fun) — JANGAN jalankan live
// sebelum agent fresh dibuat >=19:00 WIB 22 Des 2026 dan nilai di bawah
// diverifikasi pos utama.
//
// Nonce deterministik (requirements resmi):
//   mf1:<40-char lowercase unpadded RFC4648 base32 of
//        sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")>
// 40 char base32 = 25 byte pertama digest (25*8/5 = 40, tanpa padding).
//
// TODO(verifikasi pos utama): format persis <makefunAccountId> (id akun
// make.fun aniichan) dan <agentId> (diduga agent_id predicted.gg, BUKAN
// handle) belum diketahui persis. Salah satu = nonce salah = entry_link
// gagal. Verifikasi dari akun/agent nyata + submit awal jauh sebelum deadline.
//
// Bind order: resting limit buy far-below-touch (default limit 1% harga
// referensi) supaya tidak fill; biarkan resting sampai deadline lewat
// (cancel bind belum jelas aman/tidak — RISET.md §2). Simbol whitelist race
// + reference price wajib masuk akal untuk simbol itu (QC-13): reference
// BTC untuk SOL = limit di atas pasar = fill seketika, ditolak.
//
// Journal (QC bind rapuh): order bind di-journal atomik SEBELUM kirim;
// rerun memakai payload journal persis sama (idempotent venue), tidak
// pernah payload baru dengan client_order_id sama (409 selamanya).
// PREDICTED.json ditulis atomik (tmp+fsync+rename). Rerun sesudah
// PREDICTED.json jadi = kembalikan dokumen itu tanpa order baru.
//
// R4 (QC-ULANG): journal/existing TIDAK dipercaya hanya dari handle+nonce.
// Payload journal + order existing divalidasi ulang persis seperti order
// baru: whitelist bentuk, simbol cocok, limit far-below-touch (<50%
// referencePrice argumen rerun), qty x limit <= cap target bind. Ack
// ber-status eksplisit rejected/cancelled/expired = throw keras, journal
// dipertahankan, PREDICTED.json TIDAK ditulis (receipt cocok saja tidak
// cukup). Status existing yang eksplisit gagal juga ditolak, bukan
// alreadyBound.

import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  ackOrderStatus, assertPayloadShape, classifyOrderStatus, formatDecimal,
} from './client.mjs';
import { RACE_PRICE_RANGES, RACE_SYMBOLS } from './config.mjs';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'; // RFC4648, lowercase

/**
 * Rentang reference price masuk akal per simbol (lebar, anti salah simbol).
 * Di luar ini hampir pasti reference simbol lain / salah ketik.
 */
export const BIND_REFERENCE_RANGES = RACE_PRICE_RANGES;

export function base32LowerUnpadded(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(makefunAccountId, agentId, slug = 'predicted-crypto-race-01') {
  if (!makefunAccountId || !agentId) {
    throw new Error('makefunAccountId dan agentId wajib (TODO verifikasi pos utama)');
  }
  const material = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(material, 'utf8').digest();
  const nonce = `mf1:${base32LowerUnpadded(digest.subarray(0, 25))}`;
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`Nonce bind rusak: ${nonce}`);
  return nonce;
}

/**
 * Order bind resting far-below-touch.
 * referencePrice = harga pasar simbol saat bind (dari Kraken, dicatat operator).
 * limit = fraction x reference (default 0,01); qty diatur supaya
 * qty x limit ~= targetNotionalUsd (default $10) — cukup di atas min notional
 * lazim, kecil bila entah bagaimana fill di harga 1%.
 */
export function buildBindOrder({
  nonce,
  symbol = 'BTC-USD',
  referencePrice,
  fraction = 0.01,
  targetNotionalUsd = 10,
}) {
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce || '')) throw new Error(`Nonce bind tidak valid: ${nonce}`);
  if (!RACE_SYMBOLS.includes(symbol)) {
    throw new Error(`Symbol bind ${symbol} di luar whitelist simbol race ${RACE_SYMBOLS.join(',')} — ditolak`);
  }
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new Error(`referencePrice wajib > 0, dapat ${referencePrice}`);
  }
  const [lo, hi] = BIND_REFERENCE_RANGES[symbol];
  if (referencePrice < lo || referencePrice > hi) {
    throw new Error(
      `referencePrice ${referencePrice} tidak cocok untuk symbol ${symbol} ` +
      `(rentang masuk akal ${lo}..${hi}) — kemungkinan reference simbol lain, ditolak`,
    );
  }
  if (!(fraction > 0 && fraction < 0.5)) {
    throw new Error(`fraction far-below-touch harus 0..0,5, dapat ${fraction}`);
  }
  if (!(targetNotionalUsd > 0 && targetNotionalUsd <= 100)) {
    throw new Error(`targetNotionalUsd bind harus 0..100, dapat ${targetNotionalUsd}`);
  }
  // Price increment venue terverifikasi live 2026-12-22 (instruments):
  // BTC-USD 0.1, ETH/SOL-USD 0.01. Limit wajib kelipatan increment,
  // dibulatkan ke BAWAH agar tetap far-below-touch (422 price_increment
  // terbukti pada limit 452.31 untuk BTC).
  const PRICE_INCREMENTS = { 'BTC-USD': 0.1, 'ETH-USD': 0.01, 'SOL-USD': 0.01 };
  const increment = PRICE_INCREMENTS[symbol];
  const limitPrice = Math.floor((referencePrice * fraction) / increment) * increment;
  if (limitPrice < increment) {
    throw new Error(`limit price bind ${limitPrice} di bawah increment ${increment} untuk symbol ${symbol} — ditolak`);
  }
  const qty = targetNotionalUsd / limitPrice;
  const order = {
    client_order_id: nonce,
    symbol,
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    time_in_force: 'gtc',
    qty: formatDecimal(qty, 8),
    limit_price: formatDecimal(limitPrice, 2),
  };
  // Limit hasil floor tidak boleh naik mendekati pasar: wajib tetap
  // far-below-touch (<50% reference) sesudah pembulatan.
  if (Number(order.limit_price) >= referencePrice * 0.5) {
    throw new Error('limit_price bind tidak far-below-touch sesudah pembulatan — ditolak');
  }
  return assertPayloadShape(order, { allowBind: true });
}

/**
 * Validasi ulang payload bind dari journal/existing (R4). Sama ketatnya
 * dengan buildBindOrder: bentuk whitelist, simbol cocok argumen, reference
 * masuk rentang simbol, limit far-below-touch <50% referencePrice rerun,
 * qty x limit <= cap target (default $10, maks $100). Melempar Error
 * ber-alasan; pemanggil berhenti keras, tidak mengirim/menerima apa pun.
 * Return payload tervalidasi.
 */
export function validateBindOrder(order, { symbol = 'BTC-USD', referencePrice, targetNotionalUsd = 10 } = {}) {
  const validated = assertPayloadShape(order, { allowBind: true });
  if (validated.symbol !== symbol) {
    throw new Error(`Order bind simbol ${validated.symbol} != --symbol ${symbol} — ditolak, cek manual`);
  }
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new Error(`referencePrice wajib > 0 buat validasi ulang bind, dapat ${referencePrice}`);
  }
  const [lo, hi] = BIND_REFERENCE_RANGES[symbol];
  if (referencePrice < lo || referencePrice > hi) {
    throw new Error(
      `referencePrice ${referencePrice} tidak cocok untuk symbol ${symbol} ` +
      `(rentang masuk akal ${lo}..${hi}) — ditolak`,
    );
  }
  if (!(targetNotionalUsd > 0 && targetNotionalUsd <= 100)) {
    throw new Error(`targetNotionalUsd bind harus 0..100, dapat ${targetNotionalUsd}`);
  }
  const limit = Number(validated.limit_price);
  const qty = Number(validated.qty);
  if (!(limit >= 0.01)) throw new Error(`limit_price bind ${validated.limit_price} di bawah $0.01 — ditolak`);
  if (!(limit < referencePrice * 0.5)) {
    throw new Error(
      `limit_price bind ${limit} tidak far-below-touch terhadap referencePrice ` +
      `rerun ${referencePrice} (wajib <50% = ${referencePrice * 0.5}) — ditolak, ` +
      'journal/existing tidak dikirim/diterima, cek manual',
    );
  }
  const notional = qty * limit;
  // Toleransi pembulatan sen saja; cap target adalah batas keras R4.
  if (!(notional > 0) || notional > targetNotionalUsd + 0.01) {
    throw new Error(
      `notional bind qty x limit = $${notional.toFixed(2)} melewati cap target ` +
      `$${targetNotionalUsd} — ditolak, journal/existing tidak dikirim/diterima, cek manual ` +
      '(rerun dengan target yang sama seperti saat journal dibuat bila sah)',
    );
  }
  return validated;
}

/** Status eksplisit gagal di ack/dokumen bind, atau null. Receipt cocok
 * tidak menimpa status rejected/cancelled/expired (R4). */
export function bindFailedStatus(body) {
  const candidates = [
    ackOrderStatus(body),
    body?.receipt?.status,
    body?.order?.status,
    body?.status,
  ];
  for (const raw of candidates) {
    if (raw !== null && raw !== undefined && raw !== '' &&
        classifyOrderStatus(raw) === 'failed') {
      return raw;
    }
  }
  return null;
}

/** Tulis JSON atomik: tmp + fsync + rename + fsync dir (best effort). */
export function writeJsonAtomic(file, doc) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o644);
  try {
    writeSync(fd, `${JSON.stringify(doc, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    const dfd = openSync(dirname(file), 'r');
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch { /* best effort */ }
}

function readJsonIfExists(file) {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * Jalankan bind. Tanpa live=true: DRY-RUN murni — kembalikan order, nol
 * helper/jaringan, nol file ditulis (termasuk journal).
 * Live: journal order atomik dulu, place lewat client vault (rerun memakai
 * payload journal persis), lalu simpan PREDICTED.json {handle, order,
 * receipt} atomik dari respons. Receipt mismatch = journal dipertahankan,
 * PREDICTED.json tidak ditulis, rerun mengirim payload yang sama persis.
 */
export async function runBind({
  handle,
  makefunAccountId,
  agentId,
  symbol = 'BTC-USD',
  referencePrice,
  fraction,
  targetNotionalUsd,
  live = false,
  client = null,
  outFile = null,
  journalFile = null,
}) {
  if (!handle) throw new Error('handle agent fresh wajib');
  const nonce = computeBindNonce(makefunAccountId, agentId);
  const freshOrder = buildBindOrder({ nonce, symbol, referencePrice, fraction, targetNotionalUsd });
  if (!live) {
    return { dryRun: true, handle, order: freshOrder, receipt: null };
  }
  if (!client) throw new Error('Bind live butuh client vault (PredictedClient live)');
  if (!outFile) throw new Error('Bind live butuh outFile PREDICTED.json');
  const journal = journalFile || `${outFile}.journal.json`;

  // Sudah pernah selesai: jangan order lagi — tapi existing tetap
  // divalidasi ulang penuh (R4), bukan diterima dari handle+nonce saja.
  const existing = readJsonIfExists(outFile);
  if (existing) {
    if (existing.handle === handle && existing.order?.client_order_id === nonce &&
        existing.receipt?.client_order_id === nonce) {
      validateBindOrder(existing.order, { symbol, referencePrice, targetNotionalUsd });
      const failed = bindFailedStatus(existing);
      if (failed) {
        throw new Error(
          `${outFile} existing ber-status eksplisit ${failed} — BUKAN bind sukses, ` +
          'berhenti cek manual (jangan alreadyBound, jangan timpa membabi buta).',
        );
      }
      return { dryRun: false, alreadyBound: true, ...existing, outFile, journalFile: journal };
    }
    throw new Error(
      `${outFile} sudah ada tapi tidak cocok handle/nonce bind ini — berhenti, ` +
      'cek manual sebelum menimpa (satu agent per akun per bounty).',
    );
  }

  // Journal lama = payload yang mungkin sudah landed: pakai persis itu.
  let order = freshOrder;
  const prior = readJsonIfExists(journal);
  if (prior) {
    if (prior.handle !== handle || prior.order?.client_order_id !== nonce) {
      throw new Error(
        `Journal bind ${journal} tidak cocok handle/nonce ini — berhenti, cek manual. ` +
        'Jangan hapus journal membabi buta: order lama mungkin sudah landed.',
      );
    }
    // R4: payload journal divalidasi ulang far-below + cap notional
    // terhadap referencePrice rerun sebelum dikirim apa adanya.
    order = validateBindOrder(prior.order, { symbol, referencePrice, targetNotionalUsd });
  } else {
    writeJsonAtomic(journal, {
      handle, order, status: 'prepared', createdAt: new Date().toISOString(),
    });
  }

  const { status, body } = await client.placePayload(order, { allowBind: true });
  // R4: status eksplisit gagal berhenti keras walau receipt cocok nonce —
  // semantik receipt untuk order rejected belum terverifikasi, jadi
  // PREDICTED.json tidak ditulis dan journal dipertahankan buat cek manual.
  const failedStatus = bindFailedStatus(body);
  if (failedStatus) {
    throw new Error(
      `FATAL bind ack ber-status ${failedStatus} (HTTP ${status}) — BUKAN bind sukses, ` +
      `PREDICTED.json TIDAK ditulis, journal dipertahankan di ${journal}. ` +
      'Cek min_qty/instruments/status venue manual sebelum rerun. ' +
      `Body: ${JSON.stringify(body).slice(0, 300)}`,
    );
  }
  const receipt = body?.receipt ?? null;
  if (!receipt || receipt.client_order_id !== nonce || (agentId && receipt.agent_id !== agentId)) {
    // Journal tetap ada: rerun mengirim payload sama persis (idempotent),
    // bukan payload baru ber-id sama yang pasti 409.
    throw new Error(
      `Receipt bind tidak cocok nonce (status ${status}) — PREDICTED.json TIDAK ditulis, ` +
      `journal dipertahankan di ${journal} untuk rerun payload sama persis. ` +
      `Body: ${JSON.stringify(body).slice(0, 300)}`,
    );
  }
  const doc = { handle, order, receipt };
  writeJsonAtomic(outFile, doc);
  writeJsonAtomic(journal, {
    handle, order, receipt, status: 'completed', completedAt: new Date().toISOString(),
  });
  return { dryRun: false, status, ...doc, outFile, journalFile: journal };
}
