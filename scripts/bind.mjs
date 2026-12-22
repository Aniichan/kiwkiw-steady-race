#!/usr/bin/env node
// Bind PREDICTED.json — DRY-RUN default, nol helper/jaringan tanpa --live.
// Live butuh DUA gerbang: flag --live DAN env PREDICTED_LIVE=1, dan hanya
// sesudah agent fresh dibuat >=19:00 WIB 22 Des 2026 + key masuk vault.
// Live juga memverifikasi --reference-price terhadap feed Kraken simbol
// itu (QC-13): reference simbol lain / basi >25% = berhenti sebelum order.
// Order di-journal sebelum kirim (src/bind.mjs); rerun aman payload sama.
//
// TODO(verifikasi pos utama): --makefun-account-id dan --agent-id format
// persisnya belum diketahui (id akun make.fun + agent_id predicted.gg,
// bukan handle). Salah = nonce salah = entry_link gagal.
//
// Contoh dry-run:
//   node scripts/bind.mjs --handle <handle-fresh> \
//     --makefun-account-id <TODO> --agent-id <TODO> --reference-price 90000
// Contoh live (pos utama, sesudah verifikasi):
//   PREDICTED_LIVE=1 PREDICTED_COMMIT8=<8hex> node scripts/bind.mjs --live \
//     --handle ... --makefun-account-id ... --agent-id ... \
//     --reference-price <Kraken BTC> --out PREDICTED.json

import { runBind } from '../src/bind.mjs';
import { PredictedClient } from '../src/client.mjs';
import { loadConfig, RACE_SYMBOLS } from '../src/config.mjs';
import { fetchKrakenPrices } from '../src/feed.mjs';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
  const liveFlag = process.argv.includes('--live');
  const handle = arg('--handle');
  const makefunAccountId = arg('--makefun-account-id');
  const agentId = arg('--agent-id');
  const referencePrice = Number(arg('--reference-price'));
  const symbol = arg('--symbol', 'BTC-USD');
  const outFile = arg('--out', new URL('../PREDICTED.json', import.meta.url).pathname);

  if (!RACE_SYMBOLS.includes(symbol)) {
    console.error(`--symbol ${symbol} di luar whitelist race ${RACE_SYMBOLS.join(',')} — ditolak.`);
    process.exit(2);
  }
  if (!handle || !makefunAccountId || !agentId || !(referencePrice > 0)) {
    console.error(
      'Wajib: --handle --makefun-account-id --agent-id --reference-price (>0). ' +
      'makefunAccountId/agentId TODO verifikasi pos utama.',
    );
    process.exit(2);
  }

  if (!liveFlag) {
    const result = await runBind({ handle, makefunAccountId, agentId, symbol, referencePrice, live: false });
    console.log('DRY-RUN bind (nol helper/jaringan, nol file ditulis):');
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (process.env.PREDICTED_LIVE !== '1') {
    console.error('Bind --live ditolak: env PREDICTED_LIVE=1 juga wajib (dua gerbang).');
    process.exit(2);
  }
  const cfg = loadConfig(); // live + commit8 valid; key tetap di vault helper

  // Reference wajib cocok harga Kraken simbol ini sekarang (anti salah
  // simbol / harga basi yang membuat limit fill seketika).
  const feedCfg = { ...cfg, symbols: [symbol] };
  const prices = await fetchKrakenPrices(feedCfg);
  const feedPrice = prices[symbol];
  const deviation = Math.abs(referencePrice - feedPrice) / feedPrice;
  if (!(feedPrice > 0) || deviation > 0.25) {
    console.error(
      `Bind live ditolak: --reference-price ${referencePrice} menyimpang ` +
      `${(deviation * 100).toFixed(1)}% dari Kraken ${symbol} ${feedPrice}. ` +
      'Pakai harga Kraken simbol yang benar saat ini.',
    );
    process.exit(2);
  }
  console.log(`Reference terverifikasi: ${symbol} operator ${referencePrice}, Kraken ${feedPrice}.`);

  const client = new PredictedClient(cfg);
  const result = await runBind({
    handle, makefunAccountId, agentId, symbol, referencePrice,
    live: true, client, outFile,
  });
  console.log(`Bind live selesai, ${outFile} ditulis (journal ${result.journalFile}):`);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => { console.error('FATAL:', err.message); process.exit(1); });
