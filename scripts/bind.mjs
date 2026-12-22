#!/usr/bin/env node
// CLI bind entry: dry-run secara default, live hanya dengan dua gerbang
// (flag --live DAN PREDICTED_LIVE=1) plus commit8 valid.
//
// Alur live yang aman terhadap rerun:
//   1. Kalau file out (PREDICTED.json) sudah ada: validasi ulang isinya
//      terhadap harga referensi rerun, lalu berhenti tanpa kirim apa pun.
//   2. Kalau journal bind ada: pakai payload journal persis (sesudah
//      validasi ulang), jangan bangun payload baru yang bisa berbeda.
//   3. Kalau belum ada keduanya: bangun payload, tulis journal SEBELUM
//      kirim, kirim lewat helper vault, tulis PREDICTED.json atomik.
// Ack berstatus rejected/cancelled/expired = berhenti keras, journal
// dipertahankan, PREDICTED.json tidak ditulis.

import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildBindOrder,
  buildPredictedRecord,
  validateBindPayload,
  validatePredictedRecord,
} from '../src/bind.mjs';
import {
  PredictedClient,
  assertNoEnvKey,
  parseStrictFlag,
  validateCommit8,
} from '../src/client.mjs';
import { fetchKrakenPrices } from '../src/feed.mjs';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEAD_STATUSES = new Set(['rejected', 'cancelled', 'canceled', 'expired']);

export function parseBindArgs(argv) {
  const args = { live: false, symbol: 'BTC-USD', out: join(PROJECT_ROOT, 'PREDICTED.json') };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`flag ${flag} butuh nilai`);
      return argv[i];
    };
    switch (flag) {
      case '--live': args.live = true; break;
      case '--handle': args.handle = next(); break;
      case '--makefun-account-id': args.makefunAccountId = next(); break;
      case '--agent-id': args.agentId = next(); break;
      case '--symbol': args.symbol = next(); break;
      case '--reference-price': args.referencePrice = Number(next()); break;
      case '--out': args.out = resolve(next()); break;
      default: throw new Error(`argumen tidak dikenal: ${flag}`);
    }
  }
  return args;
}

async function readJsonIfExists(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw new Error(`gagal membaca ${path}: ${err.message}`);
  }
}

async function writeJsonAtomic(path, value) {
  const tempPath = `${path}.tmp-${process.pid}`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tempPath, path);
}

async function referencePriceFor(args, env) {
  if (Number.isFinite(args.referencePrice) && args.referencePrice > 0) {
    return args.referencePrice;
  }
  const prices = await fetchKrakenPrices({
    baseUrl: env.PREDICTED_KRAKEN_BASE_URL ?? 'https://api.kraken.com',
    symbols: [args.symbol],
  });
  return prices[args.symbol].mid;
}

export async function runBind(argv, env = process.env, deps = {}) {
  assertNoEnvKey(env);
  const args = parseBindArgs(argv);
  const log = deps.log ?? ((line) => console.log(line));

  if (!args.live) {
    const referencePrice = await referencePriceFor(args, env);
    const order = buildBindOrder({ ...args, referencePrice });
    log('[bind] DRY-RUN: tidak ada order dikirim, tidak ada file ditulis.');
    log(JSON.stringify({ handle: args.handle, order }, null, 2));
    return { dryRun: true, order };
  }

  if (!parseStrictFlag(env.PREDICTED_LIVE, 'PREDICTED_LIVE')) {
    throw new Error('bind live butuh PREDICTED_LIVE=1 selain flag --live');
  }
  validateCommit8(env.PREDICTED_COMMIT8 ?? '');
  if (env.PREDICTED_COMMIT8 === '00000000') {
    throw new Error('PREDICTED_COMMIT8 placeholder tidak boleh untuk bind live');
  }

  const referencePrice = await referencePriceFor(args, env);

  const existing = await readJsonIfExists(args.out);
  if (existing !== null) {
    validatePredictedRecord(existing, { referencePrice });
    log(`[bind] ${args.out} sudah ada dan valid; tidak mengirim ulang.`);
    return { dryRun: false, alreadyBound: true, record: existing };
  }

  const journalPath = `${args.out}.journal.json`;
  const journal = await readJsonIfExists(journalPath);
  let order;
  if (journal !== null) {
    order = validateBindPayload(journal.order ?? journal, { referencePrice });
    log('[bind] memakai payload journal bind yang sudah ada (validasi ulang lolos).');
  } else {
    order = buildBindOrder({ ...args, referencePrice });
    await writeJsonAtomic(journalPath, {
      journaledAt: new Date().toISOString(),
      handle: args.handle,
      order,
    });
    log(`[bind] journal ditulis ke ${journalPath} sebelum kirim.`);
  }

  // Tag bind adalah nonce mf1:... bukan tag race mf1.<commit8>.<n>,
  // jadi payload dikirim persis lewat runner helper (sendBindOrder),
  // bukan lewat PredictedClient.placeOrder yang memvalidasi tag race.
  const receipt = await sendBindOrder({ order, env, runner: deps.runner });
  const record = buildPredictedRecord({ handle: args.handle, order, receipt });
  await writeJsonAtomic(args.out, record);
  log(`[bind] bind diterima venue; ${args.out} ditulis atomik.`);
  return { dryRun: false, alreadyBound: false, record };
}

// Kirim payload bind persis (dengan nonce mf1:) lewat runner helper
// vault. Dipisah dari PredictedClient.placeOrder karena tag bind dan
// tag race adalah dua format berbeda yang tidak boleh dicampur.
export async function sendBindOrder({ order, env = process.env, runner }) {
  assertNoEnvKey(env);
  validateBindPayload(order);
  const client = new PredictedClient({ env, live: true, runner });
  if (typeof client.runner !== 'function') {
    throw new Error('runner helper tidak tersedia');
  }
  const result = await client.runner({
    command: 'place-order',
    payload: order,
    helperPath: client.helperPath,
    pythonPath: client.pythonPath,
    timeoutMs: client.timeoutMs,
  });
  const status = typeof result === 'string' ? 200 : result.status;
  const body = typeof result === 'string' ? JSON.parse(result) : result.body;
  if (Number.isFinite(status) && status >= 400) {
    throw new Error(`bind ditolak venue: HTTP ${status} ${JSON.stringify(body).slice(0, 200)}`);
  }
  const inner = body?.data ?? body;
  const receipt = inner?.receipt ?? inner;
  const orderStatus = String(receipt?.status ?? inner?.status ?? '').toLowerCase();
  if (DEAD_STATUSES.has(orderStatus)) {
    throw new Error(
      `bind berstatus ${orderStatus}; journal dipertahankan, PREDICTED.json tidak ditulis`,
    );
  }
  return receipt;
}

const isMain = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runBind(process.argv.slice(2)).catch((err) => {
    console.error(`[bind] GAGAL: ${err.message}`);
    process.exitCode = 2;
  });
}
