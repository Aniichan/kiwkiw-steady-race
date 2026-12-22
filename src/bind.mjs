// Bind entry ke agent predicted.gg: satu order limit resting jauh di
// bawah harga pasar yang client_order_id-nya membawa nonce komitmen
// mf1:<base32>. Order ini bukan trading; dia bukti pengikat antara
// akun make.fun, agent predicted.gg, dan repo entry. Karena itu
// harganya sengaja 1% dari harga referensi: resting, tidak akan fill,
// dan tetap hidup sebagai bukti sampai deadline.
//
// Modul ini murni (tanpa I/O): membangun nonce, payload, dan validasi.
// Urusan kirim + journal + tulis PREDICTED.json ada di scripts/bind.mjs.

import { createHash } from 'node:crypto';

import { SYMBOLS, ValidationError, toDecimalString } from './client.mjs';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// Base32 RFC 4648 huruf kecil tanpa padding. Ditulis manual supaya
// tidak ada dependency dan format nonce stabil lintas versi Node.
export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(text) {
  if (typeof text !== 'string' || !/^[a-z2-7]+$/.test(text)) {
    throw new ValidationError(`bukan base32 huruf kecil valid: ${JSON.stringify(text)}`);
  }
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of text) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// Nonce komitmen: sha256 atas handle + id akun make.fun + id agent,
// di-base32-kan. Deterministik: input sama selalu menghasilkan nonce
// sama, jadi rerun bind tidak menciptakan identitas kedua.
export function bindNonce({ handle, makefunAccountId, agentId }) {
  for (const [field, value] of Object.entries({ handle, makefunAccountId, agentId })) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new ValidationError(`bind butuh ${field} non-kosong`);
    }
  }
  const digest = createHash('sha256')
    .update(`mf1-bind:${handle.trim()}:${makefunAccountId.trim()}:${agentId.trim()}`)
    .digest();
  return `mf1:${base32Encode(digest)}`;
}

export function isBindNonce(value) {
  return typeof value === 'string' && /^mf1:[a-z2-7]{20,}$/.test(value);
}

export const BIND_PRICE_FRACTION = 0.01;
export const BIND_TARGET_NOTIONAL_USD = 10;
export const FAR_BELOW_TOUCH_FRACTION = 0.5;

// Harga bind harus jauh di bawah sentuhan pasar (<50% referensi) pada
// saat kirim maupun rerun. Kalau harga pasar runtuh mendekati harga
// bind, order bukti bisa ikut fill: itu yang pagar ini cegah.
export function isFarBelowTouch(limitPrice, referencePrice) {
  return Number.isFinite(limitPrice) && Number.isFinite(referencePrice)
    && limitPrice > 0 && referencePrice > 0
    && limitPrice < referencePrice * FAR_BELOW_TOUCH_FRACTION;
}

export function buildBindOrder({
  handle,
  makefunAccountId,
  agentId,
  symbol = 'BTC-USD',
  referencePrice,
  targetNotionalUsd = BIND_TARGET_NOTIONAL_USD,
}) {
  if (!SYMBOLS.includes(symbol)) {
    throw new ValidationError(`simbol bind di luar whitelist: ${JSON.stringify(symbol)}`);
  }
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new ValidationError(`referencePrice harus positif: ${referencePrice}`);
  }
  if (!Number.isFinite(targetNotionalUsd) || targetNotionalUsd <= 0) {
    throw new ValidationError(`targetNotionalUsd harus positif: ${targetNotionalUsd}`);
  }
  const limitPrice = Math.round(referencePrice * BIND_PRICE_FRACTION * 100) / 100;
  if (limitPrice <= 0) {
    throw new ValidationError(`harga bind hasil hitung tidak positif dari referensi ${referencePrice}`);
  }
  if (!isFarBelowTouch(limitPrice, referencePrice)) {
    throw new ValidationError(
      `harga bind ${limitPrice} tidak jauh di bawah referensi ${referencePrice}`,
    );
  }
  const qty = Math.floor((targetNotionalUsd / limitPrice) * 1e8) / 1e8;
  if (qty <= 0) {
    throw new ValidationError('qty bind hasil hitung tidak positif');
  }
  return {
    client_order_id: bindNonce({ handle, makefunAccountId, agentId }),
    symbol,
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    time_in_force: 'gtc',
    qty: toDecimalString(qty, 'qty bind'),
    limit_price: limitPrice.toFixed(2),
  };
}

// Validasi ulang payload bind dari journal / PREDICTED.json lama sebelum
// dipercaya lagi: bentuk, whitelist, nonce, dan far-below-touch terhadap
// referensi rerun. Payload asing atau raksasa ditolak, tidak dikirim.
export function validateBindPayload(payload, { referencePrice, maxNotionalUsd = 100 } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ValidationError('payload bind bukan object');
  }
  if (!isBindNonce(payload.client_order_id)) {
    throw new ValidationError(`client_order_id bind bukan nonce mf1: ${JSON.stringify(payload.client_order_id)}`);
  }
  if (!SYMBOLS.includes(payload.symbol)) {
    throw new ValidationError(`simbol bind asing: ${JSON.stringify(payload.symbol)}`);
  }
  if (payload.side !== 'buy' || payload.type !== 'limit') {
    throw new ValidationError('order bind harus buy limit');
  }
  const qty = Number(payload.qty);
  const limitPrice = Number(payload.limit_price);
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(limitPrice) || limitPrice <= 0) {
    throw new ValidationError('qty/limit_price bind tidak valid');
  }
  if (qty * limitPrice > maxNotionalUsd) {
    throw new ValidationError(
      `notional bind $${(qty * limitPrice).toFixed(2)} melebihi cap $${maxNotionalUsd}`,
    );
  }
  if (referencePrice !== undefined && !isFarBelowTouch(limitPrice, referencePrice)) {
    throw new ValidationError(
      `harga bind ${limitPrice} tidak lagi jauh di bawah referensi rerun ${referencePrice}; `
      + 'menolak kirim ulang',
    );
  }
  return payload;
}

// Bentuk PREDICTED.json yang ditulis sesudah bind live diterima venue:
// handle + order persis yang dikirim + receipt dari venue.
export function buildPredictedRecord({ handle, order, receipt }) {
  if (typeof handle !== 'string' || handle.trim() === '') {
    throw new ValidationError('record PREDICTED butuh handle');
  }
  validateBindPayload(order);
  if (!receipt || typeof receipt !== 'object') {
    throw new ValidationError('record PREDICTED butuh receipt venue');
  }
  return { handle: handle.trim(), order, receipt };
}

export function validatePredictedRecord(record, options = {}) {
  if (!record || typeof record !== 'object') {
    throw new ValidationError('PREDICTED.json bukan object');
  }
  if (typeof record.handle !== 'string' || record.handle.trim() === '') {
    throw new ValidationError('PREDICTED.json tanpa handle');
  }
  validateBindPayload(record.order, options);
  if (!record.receipt || typeof record.receipt !== 'object') {
    throw new ValidationError('PREDICTED.json tanpa receipt');
  }
  if (record.receipt.client_order_id !== undefined
      && record.receipt.client_order_id !== record.order.client_order_id) {
    throw new ValidationError('receipt client_order_id tidak cocok dengan order bind');
  }
  return record;
}
