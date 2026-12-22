# kiwkiw-steady-race

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/Aniichan/kiwkiw-steady-race/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/Aniichan/kiwkiw-steady-race/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

Low-turnover volatility-targeted paper-trading bot for the predicted.gg crypto race. Steady exposure, variance control first.

## Run it

```sh
python3 main.py
```

---

Bot paper-trading **low-turnover vol-target** untuk race `predicted-crypto-race-01`
($100 free, buka 22 Des 2026 19:00 WIB / 12:00Z, tutup 23 Des 2026 19:00 WIB / 12:00Z,
rank MPPM gamma=10 dua split 12 jam, paid wajib MPPM>0, min 10 fills crypto,
>=80% accepted orders ter-tag `mf1.<commit8>.<n>`).

Tesis: MPPM gamma=10 menghukum varians, jadi exposure kecil steady mengalahkan
bot agresif. **Edge belum terbukti** — desain bertahan, bukan janji menang.
Status builder-fix ronde 3 2026-12-22: fix QC-01..QC-18 + QC-ULANG
R1-R6 selesai, suite QC **18/18**, regresi QC-ULANG **19/19**, dan
`npm test` **22/22 hijau**, **mock test saja, belum live, builder tidak
mensertifikasi sendiri** (QC independen ulang wajib sebelum order pertama).

## Peringatan agent lama

Agent `kiwkiw-steady` dibuat 2026-12-22T10:49:50Z, **sebelum** Genesis Lock
12:00Z — tidak eligible race, avatar belum custom. **Jangan place order
pakai agent/key itu.** Fresh agent wajib dibuat >=19:00 WIB oleh Alvvy/pos
utama, key barunya masuk Secure Vault connection `custom.predicted-gg`
(menggantikan key lama di connection yang sama), nama logis + avatar custom
dipasang dan dipertahankan sampai deadline.

## Arsitektur

- **Nol env key.** Bot tidak pernah melihat key. Live memanggil helper vault
  via `child_process`: `python3 ~/workspace/custom-connectors/custom.predicted-gg/bin/predicted.py
  account|positions|orders|place-order <file.json-temp>`, parse output
  `{status, body}`. Helper menyuntikkan Bearer surrogate dari vault.
- **Dry-run default** = simulasi lokal penuh: nol jaringan, nol helper.
  Live hanya `PREDICTED_LIVE=1` + `PREDICTED_COMMIT8` 8 hex commit final
  (placeholder `00000000` ditolak live). `PREDICTED_API_KEY` ditolak keras.
- **Tagging 100%:** semua order race `client_order_id = mf1.<commit8>.<n>`,
  `n` naik persisten di `state.json`, dialokasikan + di-journal sebagai
  pending + disimpan **sebelum** kirim. Pending direkonsiliasi **sebelum**
  early-return slot/feed/halt (restart slot sama + feed mati tetap jalan):
  status venue `filled`/`partially_filled` = fill, `rejected`/`cancelled`/
  `expired` = failed, `open` = journal dipertahankan + order baru diblokir.
  Belum ada di venue = kirim ulang payload+id sama persis sesudah validasi
  ulang (tag commit8 config, simbol whitelist, cap notional, priceRef/qty
  per simbol); pending asing/raksasa **dikarantina**, tidak dikirim; pending
  duplikat `clientOrderId` di-dedupe (tidak kirim/hitung dobel). Live
  menyelaraskan `n` dari orders venue sebelum order baru — termasuk jalur
  halt pending kosong. Pending `open`/unknown, `has_more=true`, dan
  karantina hanya memblokir order **normal/pace**: pending flatten di
  belakang open tetap dikirim, drawdown flatten tetap direncanakan, halt
  retry flatten tetap jalan dengan `n` hasil seed (anti-duplikat per
  simbol). Pending open/unknown >60 menit (`PREDICTED_PENDING_OPEN_ALERT_MINUTES`)
  = log FATAL eskalasi operator. Reject definitif beruntun >=6 tanpa fill =
  circuit breaker: order baru berhenti, reconcile/flatten keselamatan
  tetap jalan (loop mode pun tidak berhenti di breaker).
- **Payload persis docs** (predicted.gg/skill.md + openapi.json): decimal
  strings, tepat satu `qty`/`notional`, buy = `notional`, sell/close =
  `qty` (flatten memakai qty string persis dari positions, qty sell
  dibulatkan ke bawah agar tidak pernah melebihi holding). Whitelist keras:
  field di luar daftar bot (termasuk `extended_hours`) dan simbol di luar
  `BTC-USD`/`ETH-USD`/`SOL-USD` ditolak sebelum helper.
- **Feed Kraken publik** (venue tanpa market data): satu request
  `GET https://api.kraken.com/0/public/Ticker?pair=XBTUSD,ETHUSD,SOLUSD`,
  harga mid ask/bid dari kunci `XXBTZUSD`/`XETHZUSD`/`SOLUSD`. Book wajib
  valid tidak crossed, spread <=5%, `error` non-kosong bentuk apa pun =
  tolak, last trade tidak pernah jadi harga cadangan (menyimpang >25% dari
  mid = bad print, tolak). Lompatan >60% dari sampel terakhir ditahan satu
  tick menunggu konfirmasi. Feed gagal = **nol order baru** (pending lama
  tetap direkonsiliasi), slot tidak ditandai. Sampel harga {t, price}
  terkumpul di state (maks tiap 10 mnt) buat vol terealisasi.
- **429:** helper hanya meneruskan `{status, body}`, header `Retry-After`
  tidak sampai ke bot. Maka order kena 429 tidak di-retry cepat — pending
  journal dipertahankan, tick cron berikut (15 mnt) mencoba lagi. Read kena
  429 di-retry backoff 30dtk berlipat, semua tidur retry di-cap 120 dtk
  (termasuk `retry_after` dari body). 5xx/ambiguous order di-retry payload
  sama persis (idempotent), maks `PREDICTED_MAX_RETRIES`.
- **Instruments 401 tercatat:** helper `instruments` saat ini auth=False
  padahal docs mewajibkan agent key, jadi kena 401. Bot tidak bergantung
  instruments; min_qty/increment per simbol **belum terverifikasi** —
  pos utama verifikasi sesudah key fresh masuk (jangan akali secret).
- **Lock + kill:** `bot.lock` anti dua proses — holder ber-pid hidup tidak
  pernah dicuri walau mtime tua, pid mati diambil alih seketika, heartbeat
  mtime tiap 60 dtk di loop. File `KILL` / `PREDICTED_KILL=1` / Ctrl-C
  menghentikan order. Env boolean wajib persis `1`/`0`: `true`/`yes`
  ditolak keras agar typo cron tidak diam-diam dry/non-kill. State rusak
  (JSON rusak, tipe rusak, field kritis hilang, fills>placed, pending
  duplikat) = backup `state.json.corrupt-*` + **tombstone persisten**
  `state.json` `recoveredFromCorrupt=true`: live exit 2 di run itu dan
  semua cron berikut, nextOrderN tidak reset diam-diam. Reset hanya
  eksplisit operator (lihat Cara stop).

## Strategi

- Long-only equal-weight BTC/ETH/SOL-USD. Vol-target exposure gross =
  target vol 0,6%/hari ÷ vol terealisasi, clamp 5–20% equity (default 12%
  sebelum data vol cukup). Cap per simbol 8% equity.
- Rebalance slot 45 menit (wajib membagi split 720 menit; 180m/360m tetap
  mencapai min fills lewat pace multi-order), deadband 1% equity, cap
  turnover 8% equity/rebalance dan 80% equity/race. Entry bertahap kena cap.
- Pace fills mengejar defisit **total aman 14** (split1 separuh, split2
  menutup seluruh sisa defisit + lantai 5 fills/split), multi-order kecil
  per slot saat tertinggal jauh, mati bila total aman. Pace mendesak
  dikecualikan dari cap turnover race agar gate tidak terblokir cap.
  Simulasi dry-run terakhir: 15 orders/fills (10 split 1 + 5 split 2),
  tagged 100%, turnover $22.400,65 dari equity simulasi $100.000.
- Drawdown dari peak: >=2% exposure separuh; >=3,5% flatten semua posisi
  termasuk debu <deadband (qty persis) + halt. Halt tidak membekukan:
  pending flatten direkonsiliasi, sisa posisi di-retry flatten slot berikut,
  dan pace order sangat kecil ($400) menyelesaikan min fills bila defisit
  mendesak. Reset `halted` manual hanya untuk kembali trading normal.
- Clock guard: sebelum 19:00 WIB tidak order, sesudah tutup hanya
  rekonsiliasi catatan pending, nol kirim ulang.
- Fills lokal hanya dari status eksplisit `filled`/`partially_filled`
  (ack tanpa status sama sekali dianggap diterima + dicatat log, bentuk
  respons **belum terverifikasi live**) — pos utama wajib cek window/fills
  asli minimal sekali per split.

## Cara jalanin

```bash
cd ~/workspace/projects/makefun-predicted
npm test                      # 22 mock test builder, nol jaringan/helper asli
npm run test:qc               # 18 test serangan QC independen (wajib hijau)
npm run test:qc2              # 19 test regresi QC-ULANG R1-R6 (wajib hijau)
npm run test:qc3              # 19 test regresi QC-FINAL F1/F2 (wajib hijau)
node src/bot.mjs --simulate   # fast-forward dry-run 24 jam (harga simulasi)
node src/bot.mjs --once       # satu tick idempotent (dry-run default)
node scripts/bind.mjs --handle <h> --makefun-account-id <id> \
  --agent-id <id> --reference-price <harga BTC Kraken>   # bind DRY-RUN
```

## Urutan eksekusi >=19:00 WIB (pos utama, jangan lompat)

1. Buat fresh agent (owner aniichan), nama logis + avatar custom, verifikasi
   `created_at >= 2026-12-22T12:00:00Z`, status active. Key sekali tampil
   masuk Secure Vault connection `custom.predicted-gg` — jangan di chat/env/file.
2. Read-only cek helper: `account` (equity/starting_cash), `positions`,
   `orders` kosong. Verifikasi instruments/min_qty bila helper sudah auth.
3. **TODO verifikasi:** format persis `makefunAccountId` + `agentId` buat
   nonce bind (diduga id akun make.fun + `agent_id` predicted.gg, bukan
   handle). Salah = entry_link gagal.
4. Bind live (dua gerbang): resting limit far-below-touch (1% harga BTC),
   simpan `PREDICTED.json` root. Biarkan resting sampai deadline.
   ```bash
   PREDICTED_LIVE=1 PREDICTED_COMMIT8=<sementara-8hex-valid> \
     node scripts/bind.mjs --live --handle <handle-fresh> \
     --makefun-account-id <terverifikasi> --agent-id <terverifikasi> \
     --reference-price <harga BTC Kraken> --out PREDICTED.json
   ```
   (commit8 di langkah ini hanya gerbang config; tag race memakai commit
   final langkah 5. Bind live memverifikasi reference vs Kraken simbol itu,
   order di-journal di `PREDICTED.json.journal.json` sebelum kirim — rerun
   memakai payload journal persis sesudah validasi ulang far-below-touch
   (<50% reference rerun) + cap notional target, `PREDICTED.json` ditulis
   atomik; existing `PREDICTED.json` divalidasi ulang yang sama, ack
   ber-status rejected/cancelled/expired berhenti keras tanpa menulis
   `PREDICTED.json` (journal dipertahankan). Simbol bind hanya
   BTC/ETH/SOL-USD, reference simbol lain ditolak.)
5. Buat repo GitHub publik **setelah opening** dari folder ini (main.py,
   LICENSE MIT, README, PREDICTED.json, src/, scripts/, test/; `.gitignore`
   menahan state/secret; `.makefun/owner.json` bila owner repo != login
   make.fun). Commit final, bekukan — **jangan ubah commit di tengah race**.
   `commit8` = 8 hex pertama SHA commit yang disubmit.
6. Submit awal sedini mungkin (validasi entry_link/intake, kuota 20/hari).
7. Pasang cron checkpoint di bawah, pantau `bot.log` + `state.json`.
8. Submit terakhir sebelum 23 Des 19:00 WIB = entry final (commit sama).

## Cron checkpoint (instruksi persis buat pos utama — belum dipasang builder)

Bot `--once` idempotent: slot 45 mnt yang sudah diproses tidak diulang,
sampel harga tetap terkumpul, pending direkonsiliasi. Cron tiap 15 menit
(VM timezone UTC, interval 15 mnt tidak peduli timezone):

```cron
*/15 * * * * cd /home/hatch/workspace/projects/makefun-predicted && PREDICTED_LIVE=1 PREDICTED_COMMIT8=<8hex-commit-final> PREDICTED_PYTHON=/usr/bin/python3 /usr/bin/node src/bot.mjs --once >> bot.log 2>&1
```

- Pasang hanya sesudah langkah 1–6 di atas beres. Ganti `<8hex-commit-final>`.
- Checkpoint = `state.json` (nextOrderN, pending, fills, turnover) + `bot.log`.
  Cadangkan `state.json` sebelum cron pertama dan tiap cek manual:
  `cp state.json state.checkpoint-$(date -u +%Y%m%dT%H%M%SZ).json`
- **Cara stop:** `touch KILL` di folder ini (tick berikut nol order), lalu
  hapus baris cron. Cek pending di state + orders venue sebelum restart;
  hapus `KILL` hanya sesudah paham penyebab stop.
- State rusak saat live = tombstone persisten, bot exit 2 tiap cron
  selamanya sampai **reset eksplisit operator**: stop cron, cek
  orders/fills asli di venue + backup `state.json.corrupt-*`, lalu hapus/
  ganti `state.json` manual (atau pulihkan `nextOrderN`/fills dari venue +
  set `recoveredFromCorrupt=false` manual). Jangan hapus membabi buta
  sebelum cek venue — reset itu yang mengizinkan live jalan lagi.

## Konfigurasi (env)

| Env | Default | Arti |
|---|---|---|
| `PREDICTED_LIVE` | mati | `1` = live via helper vault |
| `PREDICTED_COMMIT8` | `00000000` dry saja | 8 hex commit final, wajib live |
| `PREDICTED_SYMBOLS` | `BTC-USD,ETH-USD,SOL-USD` | simbol predicted.gg |
| `PREDICTED_HELPER` | `~/workspace/custom-connectors/custom.predicted-gg/bin/predicted.py` | helper vault |
| `PREDICTED_PYTHON` | `python3` | interpreter helper |
| `PREDICTED_KRAKEN_BASE_URL` | `https://api.kraken.com` | feed publik |
| `PREDICTED_REBALANCE_MINUTES` | `45` | slot rebalance |
| `PREDICTED_TARGET_FILLS_PER_SPLIT` | `7` | target fills/split |
| `PREDICTED_SIM_EQUITY_USD` | `100000` | equity simulasi dry-run |
| `PREDICTED_STATE_FILE` / `PREDICTED_KILL_FILE` / `PREDICTED_LOCK_FILE` | folder proyek | path state/kontrol |
| `PREDICTED_KILL` | mati | `1` = kill switch (`true` ditolak) |
| `PREDICTED_MAX_ORDER_NOTIONAL_USD` | `25000` | cap absolut satu order non-flatten; min $400/order pace min (di bawah ditolak config), order alami di atas cap di-clamp |
| `PREDICTED_PENDING_OPEN_ALERT_MINUTES` | `60` | umur pending open/unknown pemicu log FATAL eskalasi |
| `PREDICTED_REJECT_BREAKER_THRESHOLD` | `6` | reject beruntun pemicu circuit breaker |

Parameter exposure/cap/drawdown lain: `src/config.mjs`.

## File

- `src/config.mjs` — gerbang dry/live, commit8, tanpa env key.
- `src/client.mjs` — helper vault child_process, payload/tag/decimal, parse.
- `src/feed.mjs` — Kraken Ticker publik, gagal = nol order.
- `src/strategy.mjs` — strategi murni + vol dari sampel bertimestamp.
- `src/state.mjs` — state atomik: slot, nextOrderN, pending, sampel harga.
- `src/lock.mjs` — lock file anti dobel proses.
- `src/bind.mjs` + `scripts/bind.mjs` — nonce mf1:base32 + bind PREDICTED.json.
- `src/bot.mjs` — tick idempotent, rekonsiliasi pending, simulasi.
- `main.py` — entrypoint deliverable: salin `PREDICTED.json` ke `/output/`.
- `LICENSE` MIT, `.gitignore` secret/state, `PREDICTED.example.json` contoh bentuk.
- `test/bot.test.mjs` — 22 mock test builder. `test/qc.test.mjs` — 18 test
  serangan QC. `test/qc2.test.mjs` — 19 test regresi QC-ULANG R1-R6.
  `test/qc3.test.mjs` — 19 test regresi QC-FINAL F1/F2.
  `QC.md` vonis QC ronde 1, `QC-ULANG.md` vonis QC ronde 2,
  `QC-FINAL.md` vonis QC final. `RISET.md` riset aturan/API.
  `HASIL.md` laporan builder-fix ronde 4.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
