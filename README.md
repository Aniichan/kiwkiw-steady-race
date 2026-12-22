# kiwkiw-steady-race

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/Aniichan/kiwkiw-steady-race/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/Aniichan/kiwkiw-steady-race/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

Bot paper-trading low-turnover dengan target volatilitas untuk race
crypto predicted.gg di make.fun. Exposure kecil dan stabil, kontrol
varians di depan, turnover ditekan serendah mungkin.

## Jalankan

```sh
python3 main.py
```

Entrypoint itu menyalin `PREDICTED.json` (bukti bind agent) ke
`/output/`. Trading-nya sendiri dijalankan bot Node lewat cron:

```bash
npm test                    # semua test mock, nol jaringan/helper asli
node src/bot.mjs --simulate # fast-forward dry-run 24 jam
node src/bot.mjs --once     # satu tick idempotent (dry-run default)
node scripts/bind.mjs --handle <h> --makefun-account-id <id> \
  --agent-id <id> --reference-price <harga BTC>   # bind DRY-RUN
```

## Aturan race yang dikejar

- Race `predicted-crypto-race-01`: modal paper $100, jendela 24 jam
  mulai 22 Des 2026 19:00 WIB, rank MPPM gamma=10 dalam dua split
  12 jam (split1 19:00–07:00 WIB, split2 07:00–19:00 WIB).
- Syarat paid: MPPM > 0, minimal 10 fills crypto, minimal 5 fills
  per split, dan >=80% accepted orders ter-tag `mf1.<commit8>.<n>`.
- Bot ini men-tag 100% order race-nya dan menargetkan 6 fills/split
  sebagai buffer di atas gerbang 5.

## Tesis strategi

MPPM gamma=10 menghukum varians dengan keras, jadi exposure kecil yang
steady mengalahkan bot agresif yang sesekali meledak. Edge belum
terbukti; ini desain bertahan, bukan janji menang.

- Long-only equal-weight BTC/ETH/SOL-USD.
- Gross exposure = target vol 0,6%/hari dibagi volatilitas
  terealisasi dari sampel harga, di-clamp 5–20% equity
  (default 12% sebelum data vol cukup). Cap per simbol 8% equity.
- Rebalance hanya bila deviasi exposure melewati deadband 1% equity.
  Cap turnover 8% equity per tick dan 35% equity per hari WIB.
- Pace fills: defisit terhadap target split dikejar dengan order beli
  kecil ($400 pada equity simulasi $100.000, diskalakan untuk equity
  kecil) yang makin mendesak menjelang akhir split.
- Drawdown dari peak equity: >=2% exposure dipotong separuh,
  >=3,5% semua posisi di-flatten dan bot halt.

## Keamanan dan idempotensi

- **Nol env key.** Bot tidak pernah melihat API key. `PREDICTED_API_KEY`
  dan kawan-kawannya ditolak keras bila terisi. Live hanya lewat helper
  vault `custom.predicted-gg/bin/predicted.py` (subprocess) yang
  menyuntikkan kredensial dari Secure Vault di sisi Python.
- **Dry-run default.** Tanpa `PREDICTED_LIVE=1`, semua order adalah
  simulasi lokal: nol jaringan ke venue, nol helper. Flag boolean env
  wajib persis `1`/`0`; `true`/`yes` ditolak agar typo cron tidak
  diam-diam mengubah arti.
- **Journal sebelum kirim.** Nomor tag `n` dialokasikan monoton,
  entri pending ditulis ke `state.json` dan disimpan sebelum order
  dikirim. Pending yang belum terkonfirmasi venue tidak pernah
  dikirim ulang dengan nomor sama; dia memblokir order baru sampai
  statusnya jelas. Reject definitif membersihkan journal, error
  ambigu (timeout/5xx/429) mempertahankannya.
- **Feed Kraken publik** untuk harga BTC/ETH/SOL (venue tidak punya
  market data). Book crossed, spread >5%, error Kraken, atau last
  trade menyimpang >25% dari mid semuanya ditolak. Lompatan harga
  >60% ditahan satu tick menunggu konfirmasi. Feed gagal memakai
  harga terakhir di state; belum pernah ada harga berarti nol order.
- **Lock + kill.** `bot.lock` eksklusif anti dua proses; lock pid
  hidup tidak pernah dicuri, lock pid mati diambil alih. File `KILL`
  atau `PREDICTED_KILL=1` menghentikan order.
- **State korup = tombstone.** JSON rusak/tipe rusak dibackup ke
  `state.json.corrupt-*`, tombstone persisten ditulis, bot menolak
  jalan (exit 2) sampai operator mereset eksplisit sesudah memeriksa
  orders/fills asli di venue. `nextOrderN` tidak pernah reset
  diam-diam.
- **Circuit breaker.** Reject definitif beruntun >=6 menghentikan
  order normal; flatten keselamatan tetap jalan.

## Bind entry

`scripts/bind.mjs` membuat satu order limit resting di 1% harga
referensi dengan `client_order_id` nonce `mf1:<base32>` dari komitmen
handle + id akun make.fun + id agent. Dry-run default; live butuh flag
`--live` plus `PREDICTED_LIVE=1` plus commit8 valid. Payload
di-journal sebelum kirim, rerun memakai payload journal sesudah
validasi ulang far-below-touch (<50% referensi rerun) dan cap
notional, `PREDICTED.json` ditulis atomik, ack rejected/cancelled/
expired berhenti keras tanpa menulis record.

## Cron

Bot `--once` idempotent dan aman dijalankan tiap 15 menit:

```cron
*/15 * * * * cd /path/ke/repo && PREDICTED_LIVE=1 PREDICTED_COMMIT8=adfb00e3 PREDICTED_PYTHON=/usr/bin/python3 /usr/bin/node src/bot.mjs --once >> bot.log 2>&1
```

Stop: buat file `KILL` di folder repo, lalu hapus baris cron. Periksa
pending di `state.json` dan orders venue sebelum restart.

## Konfigurasi (env)

| Env | Default | Arti |
|---|---|---|
| `PREDICTED_LIVE` | mati | `1` = live via helper vault |
| `PREDICTED_COMMIT8` | `adfb00e3` | 8 hex commit final untuk tag order |
| `PREDICTED_SYMBOLS` | `BTC-USD,ETH-USD,SOL-USD` | simbol yang ditradingkan |
| `PREDICTED_HELPER` | path helper vault | helper predicted.py |
| `PREDICTED_PYTHON` | `python3` | interpreter helper |
| `PREDICTED_KRAKEN_BASE_URL` | `https://api.kraken.com` | feed publik |
| `PREDICTED_TARGET_FILLS_PER_SPLIT` | `6` | target fills per split |
| `PREDICTED_SIM_EQUITY_USD` | `100000` | equity simulasi dry-run |
| `PREDICTED_STATE_FILE` / `PREDICTED_KILL_FILE` / `PREDICTED_LOCK_FILE` | folder repo | path state/kontrol |
| `PREDICTED_KILL` | mati | `1` = kill switch |
| `PREDICTED_RACE_START` / `PREDICTED_RACE_END` | tidak diset | jendela race ISO; di luar jendela nol order baru |

Parameter exposure/turnover/drawdown lain ada di `src/config.mjs`
dan semuanya divalidasi keras di sana.

## Struktur file

- `src/config.mjs` — baca + validasi env, gerbang dry/live.
- `src/client.mjs` — klien predicted.gg: helper vault, payload/tag/
  decimal, ack simulasi dry-run, error HTTP/timeout yang jelas.
- `src/feed.mjs` — ticker publik Kraken, validasi book/spread/jump.
- `src/strategy.mjs` — strategi murni: vol, exposure, rebalance,
  pace, flatten, split WIB.
- `src/state.mjs` — state atomik, journal pending, tombstone korup.
- `src/lock.mjs` — lock file eksklusif anti dobel proses.
- `src/bind.mjs` + `scripts/bind.mjs` — nonce bind + CLI bind.
- `src/bot.mjs` — orkestrasi tick, rekonsiliasi, simulasi, CLI.
- `main.py` — entrypoint deliverable: salin `PREDICTED.json` ke
  `/output/`.
- `test/bot.test.mjs`, `test/client.test.mjs`, `test/qc.test.mjs` —
  test perilaku + test serangan QC (mock semua, nol jaringan).
- `PREDICTED.json` bukti bind, `LICENSE` MIT.

Node >=20, nol dependency.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
