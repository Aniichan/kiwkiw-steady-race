// Bot paper-trading predicted-crypto-race-01.
// Dry-run default (simulasi lokal, NOL jaringan, NOL helper). Live hanya
// PREDICTED_LIVE=1 + PREDICTED_COMMIT8 8 hex; key agent fresh di Secure Vault,
// bot memanggil helper vault via client.mjs. Harga live dari Kraken publik.
//
// Pakai:
//   node src/bot.mjs --simulate   # fast-forward dry-run 24 jam, tanpa jaringan
//   node src/bot.mjs --once       # satu tick idempotent (cron tiap 15 mnt)
//   node src/bot.mjs              # loop sampai race selesai / kill switch
// Kill switch: file KILL di folder proyek, atau env PREDICTED_KILL=1, atau Ctrl-C.
// Lock file bot.lock mencegah dua proses bersamaan (cron + manual).
//
// Perbaikan QC ronde 2 (QC.md): pending direkonsiliasi SEBELUM early-return
// slot/feed/halt (QC-01); halt tetap retry flatten + pace min-fills kecil
// (QC-02/05); hanya status filled/partially_filled dihitung fill (QC-03);
// pending journal divalidasi ulang sebelum kirim ulang, asing = karantina
// (QC-07); reject beruntun = circuit breaker; bad-print feed ditahan
// sampai tick berikut mengonfirmasi (QC-11).
//
// Perbaikan QC-ULANG ronde 3 (R1-R6): state corrupt = tombstone persisten,
// live ditolak selamanya sampai operator reset eksplisit (R1, state.mjs +
// guard tick/main di sini); pending open/unknown/has_more/karantina hanya
// memblokir order NORMAL/pace — flatten keselamatan (pending flatten di
// belakang open, drawdown stop, halt retry) tetap jalan, pending open tua
// = FATAL eskalasi (R2); jalur halt selalu seed nextOrderN + cek has_more
// dari venue sebelum order baru, has_more memblokir pace halt tapi bukan
// flatten (R3); pending duplikat clientOrderId di-dedupe, tidak dihitung
// fill dobel (R5).
//
// Perbaikan QC-FINAL ronde 4 (F1/F2): helper orders gagal tidak lagi
// memacetkan pending flatten -- entri flatten tervalidasi dikirim ulang
// payload+id sama persis (idempotent), pending normal tetap ditahan,
// anti-duplikat plan tidak menekan kirim-ulang itu (F1). Jalur halt
// mengambil positions independen dari account: account gagal + posisi
// terbuka = flatten qty-exact tetap jalan dengan equity fallback
// peakEquity/nilai posisi (F2). Flatten yang filled di slot yang sama
// tidak di-plan ulang walau positions tick itu masih basi.

import { existsSync } from 'node:fs';
import {
  PredictedClient, ackOrderStatus, assertPayloadShape, buildOrderPayload,
  classifyOrderStatus, maxTaggedN, parseAccountEquity, parseOrdersPage,
  parsePositions, HelperError, RACE_TAG_RE,
} from './client.mjs';
import { loadConfig, MAX_PENDING_QTY, RACE_PRICE_RANGES, redactedSummary } from './config.mjs';
import { fetchKrakenPrices } from './feed.mjs';
import { acquireLock, LockHeldError } from './lock.mjs';
import { defaultState, loadState, priceSamples, pushHistory, pushPrice, saveState } from './state.mjs';
import {
  drawdownAction, exposureForVol, planOrders, realizedVolDailyFromSamples,
  safeFillsTotal, slotIdOf, splitElapsedFrac, splitOf,
} from './strategy.mjs';

/** Harga simulasi deterministik dry-run. BUKAN data pasar asli. */
export function simulatedPrice(symbol, nowMs, symbols = ['BTC-USD', 'ETH-USD', 'SOL-USD']) {
  const idx = Math.max(0, symbols.indexOf(symbol));
  const t = nowMs / 3_600_000; // jam
  const wave = 0.012 * Math.sin(t / 3 + idx * 1.7) + 0.006 * Math.sin(t / 0.9 + idx);
  const drift = 0.0004 * t; // drift kecil positif, hanya untuk simulasi
  const base = symbol.startsWith('BTC') ? 90000 : symbol.startsWith('ETH') ? 3000 : 150;
  return base * (1 + wave + drift);
}

const PENDING_REASONS = ['rebalance', 'pace-fills', 'halt-pace-fills', 'flatten-drawdown-stop'];

export class Bot {
  constructor(cfg, client, state, opts = {}) {
    this.cfg = cfg;
    this.client = client;
    this.state = state;
    this.priceFn = opts.priceFn || ((symbol, nowMs) => simulatedPrice(symbol, nowMs, cfg.symbols));
    this.fetchImpl = opts.fetchImpl; // mock Kraken di test; live default fetch bawaan
    this.log = opts.log || ((...a) => console.log(new Date().toISOString(), ...a));
    this.persist = opts.persist !== false && Boolean(cfg.stateFile);
    this.lastReconcile = null;
    // symbol -> slotId flatten terakhir yang terkonfirmasi filled/placed.
    // Positions tick yang sama bisa basi (eventual consistency): simbol
    // ini tidak di-plan flatten kedua di slot yang sama (QC-FINAL cheap).
    this.flattenFilledSlot = new Map();
  }

  save() {
    if (this.persist) saveState(this.cfg.stateFile, this.state);
  }

  killActive() {
    return this.cfg.killSwitch || (this.cfg.killFile && existsSync(this.cfg.killFile));
  }

  simEquity(prices) {
    let equity = this.state.sim.cashUsd;
    for (const [symbol, qty] of Object.entries(this.state.sim.positions)) {
      equity += qty * (prices[symbol] || 0);
    }
    return equity;
  }

  totalFills() {
    return (this.state.fillsBySplit[1] || 0) + (this.state.fillsBySplit[2] || 0);
  }

  slotsPerSplit() {
    return Math.max(1, Math.round(720 / this.cfg.rebalanceMinutes));
  }

  countPlaced(entry) {
    const { state } = this;
    state.ordersPlaced += 1;
    state.ordersTagged += 1; // semua order race ter-tag mf1.<commit8>.<n>
    state.fillsBySplit[entry.split] = (state.fillsBySplit[entry.split] || 0) + 1;
    state.turnoverNotionalUsd += entry.notionalUsd || 0;
    state.rejectStreak = 0;
    if (state.rejectBreaker) {
      state.rejectBreaker = false;
      this.log('reject breaker reset: order terisi lagi');
    }
  }

  countFailed(entry, message) {
    const { state } = this;
    state.ordersFailed += 1;
    state.rejectStreak = (state.rejectStreak || 0) + 1;
    pushHistory(state, {
      type: 'order-rejected', clientOrderId: entry?.clientOrderId, error: message,
      rejectStreak: state.rejectStreak,
    });
    const threshold = this.cfg.rejectBreakerThreshold ?? 6;
    if (state.rejectStreak >= threshold && !state.rejectBreaker) {
      state.rejectBreaker = true;
      const msg =
        `FATAL reject beruntun ${state.rejectStreak}x tanpa fill — circuit breaker aktif, ` +
        'order baru berhenti (reconcile/flatten keselamatan tetap jalan). ' +
        'Cek min_qty/instrumen/status venue, reset rejectBreaker+rejectStreak di state manual sesudah paham penyebab.';
      this.log(msg);
      pushHistory(state, { type: 'reject-breaker', error: msg });
    }
  }

  /**
   * Validasi ulang entri pending journal sebelum kirim ulang (QC-07).
   * Return string alasan karantina, atau null bila aman dikirim persis.
   */
  validatePendingEntry(entry) {
    const { cfg } = this;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'entri bukan objek';
    const payload = entry.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'payload hilang/bukan objek';
    if (payload.client_order_id !== entry.clientOrderId) return 'clientOrderId != payload.client_order_id';
    const m = RACE_TAG_RE.exec(entry.clientOrderId || '');
    if (!m) return 'client_order_id tanpa tag race';
    if (m[1] !== cfg.commit8) return `tag commit8 ${m[1]} != config ${cfg.commit8}`;
    try {
      assertPayloadShape(payload, { symbols: cfg.symbols });
    } catch (err) {
      return `payload tidak lolos whitelist: ${err.message}`;
    }
    if (entry.symbol !== payload.symbol) return 'symbol entri != payload';
    if (entry.side !== payload.side) return 'side entri != payload';
    if (![1, 2].includes(entry.split)) return `split tidak valid: ${entry.split}`;
    if (!Number.isInteger(entry.slotId) || entry.slotId < 0) return `slotId tidak valid: ${entry.slotId}`;
    if (!PENDING_REASONS.includes(entry.reason)) return `reason tidak dikenal: ${entry.reason}`;
    if (!entry.createdAt || Number.isNaN(Date.parse(entry.createdAt))) return 'createdAt tidak valid';
    const cap = cfg.maxOrderNotionalUsd ?? 25_000;
    const priceRef = entry.priceRef;
    const flattenSell = entry.side === 'sell' && entry.reason === 'flatten-drawdown-stop';
    if (!(typeof priceRef === 'number' && Number.isFinite(priceRef) && (priceRef > 0 || flattenSell))) {
      return `priceRef tidak valid: ${priceRef}`;
    }
    if (!(typeof entry.notionalUsd === 'number' && Number.isFinite(entry.notionalUsd) &&
          entry.notionalUsd >= 0)) {
      return `notionalUsd tidak valid: ${entry.notionalUsd}`;
    }
    if (!(typeof entry.quantity === 'number' && Number.isFinite(entry.quantity) && entry.quantity > 0)) {
      return `quantity tidak valid: ${entry.quantity}`;
    }
    // QC-ULANG cheap: priceRef tamper (mis. BTC priceRef $10) membypass cap
    // nilai sell. Non-flatten wajib priceRef dalam rentang masuk akal
    // simbol + qty di bawah cap absolut per simbol. Flatten dikecualikan:
    // qty exact positions venue otoritatif, priceRef boleh 0/tua, dan
    // cash_only venue menolak sell melebihi holding.
    if (!flattenSell) {
      const range = RACE_PRICE_RANGES[entry.symbol];
      if (range && (priceRef < range[0] || priceRef > range[1])) {
        return `priceRef ${priceRef} di luar rentang masuk akal ${entry.symbol} ${range[0]}..${range[1]} (tamper?)`;
      }
      const qtyCap = MAX_PENDING_QTY[entry.symbol];
      if (qtyCap && entry.quantity > qtyCap) {
        return `quantity ${entry.quantity} melewati cap qty absolut ${entry.symbol} ${qtyCap}`;
      }
    }
    if (entry.side === 'buy') {
      const notional = Number(payload.notional);
      if (!(notional > 0) || notional > cap) return `notional buy ${payload.notional} melewati cap $${cap}`;
      if (Math.abs(notional - entry.notionalUsd) > 0.02) {
        return `notional payload ${notional} != notionalUsd entri ${entry.notionalUsd}`;
      }
      // quantity entri buy hanya aproksimasi simulasi; payload notional
      // yang otoritatif dan sudah di-cap + dicocokkan di atas.
      if (priceRef > 0) {
        const impliedQty = notional / priceRef;
        if (Math.abs(impliedQty - entry.quantity) / impliedQty > 0.5) {
          return 'quantity entri jauh dari notional/priceRef';
        }
      }
    } else {
      const qty = Number(payload.qty);
      if (!(qty > 0)) return `qty sell tidak valid: ${payload.qty}`;
      if (!flattenSell && MAX_PENDING_QTY[entry.symbol] && qty > MAX_PENDING_QTY[entry.symbol]) {
        return `qty payload ${qty} melewati cap qty absolut ${entry.symbol} ${MAX_PENDING_QTY[entry.symbol]}`;
      }
      if (Math.abs(qty - entry.quantity) / entry.quantity > 0.02) {
        return `qty payload ${qty} != quantity entri ${entry.quantity}`;
      }
      if (priceRef > 0) {
        const value = qty * priceRef;
        // Flatten posisi moon boleh besar, tapi tidak melewati equity paper.
        const valueCap = flattenSell ? Math.max(cap, 100_000) : cap;
        if (value > valueCap) return `nilai sell $${value.toFixed(2)} melewati cap $${valueCap}`;
        if (entry.notionalUsd > 0 && Math.abs(value - entry.notionalUsd) / value > 0.02) {
          return 'notionalUsd entri tidak cocok qty*priceRef';
        }
      }
    }
    return null;
  }

  quarantine(entry, reason) {
    const { state } = this;
    if (!Array.isArray(state.quarantinedOrders)) state.quarantinedOrders = [];
    state.quarantinedOrders.push({ entry, reason, at: new Date().toISOString() });
    if (state.quarantinedOrders.length > 50) {
      state.quarantinedOrders.splice(0, state.quarantinedOrders.length - 50);
    }
    const msg = `FATAL pending ${entry?.clientOrderId} DIKARANTINA (tidak dikirim): ${reason}`;
    this.log(msg);
    pushHistory(state, { type: 'pending-quarantined', clientOrderId: entry?.clientOrderId, error: reason });
  }

  /**
   * Klasifikasi ack place-order (QC-03): 'placed' hanya status
   * filled/partially_filled (atau ack simulasi / status hilang sama sekali
   * dari bentuk respons yang belum terverifikasi — dicatat log).
   * Status eksplisit rejected/cancelled/expired = 'failed';
   * open/unknown eksplisit = 'open' (journal dipertahankan).
   */
  classifyAck(entry, ack) {
    if (ack?.body?.simulated) return 'placed';
    const raw = ackOrderStatus(ack?.body);
    if (raw === null || raw === undefined || raw === '') {
      if (this.cfg.live) {
        this.log(`ack ${entry.clientOrderId} tanpa status eksplisit — dianggap diterima (bentuk respons belum terverifikasi, pantau fills venue)`);
      }
      return 'placed';
    }
    const cls = classifyOrderStatus(raw);
    if (cls === 'filled') return 'placed';
    if (cls === 'failed') return 'failed';
    return 'open';
  }

  /** R2: pending open/unknown tua = FATAL eskalasi operator (tiap reconcile). */
  alertStalePending(entry, nowMs, statusLabel) {
    const createdMs = Date.parse(entry.createdAt || '');
    if (!Number.isFinite(createdMs)) return;
    const ageMinutes = (nowMs - createdMs) / 60_000;
    const threshold = this.cfg.pendingOpenAlertMinutes ?? 60;
    if (ageMinutes > threshold) {
      const msg =
        `FATAL pending ${entry.clientOrderId} status ${statusLabel} sudah ` +
        `${ageMinutes.toFixed(0)} menit (ambang ${threshold}) — eskalasi operator: ` +
        'cek orders venue manual. Order normal tetap diblokir, flatten keselamatan tetap jalan.';
      this.log(msg);
      pushHistory(this.state, {
        type: 'pending-open-stale', clientOrderId: entry.clientOrderId, error: msg,
      });
    }
  }

  isFlattenEntry(entry) {
    return entry?.reason === 'flatten-drawdown-stop' && entry?.side === 'sell';
  }

  noteFlattenFilled(entry, slotId) {
    if (this.isFlattenEntry(entry) && Number.isInteger(slotId)) {
      this.flattenFilledSlot.set(entry.symbol, slotId);
    }
  }

  /**
   * Rekonsiliasi pending journal + selaraskan nextOrderN dari venue.
   * Pending valid yang sudah ada di orders venue: dicatat menurut statusnya
   * (filled = fill, rejected = failed, open = tetap journal + blokir).
   * Pending valid yang belum ada (dan masih dalam window): kirim ulang
   * payload+id SAMA persis. Pending tidak valid: karantina, tidak dikirim.
   * Sesudah race: hanya cek status, tidak pernah kirim ulang.
   * R5: entri duplikat clientOrderId di-dedupe (salinan dibuang + FATAL
   * log, tidak dikirim/dihitung dobel). R2: pending flatten di belakang
   * pending open/unknown/ambiguous TETAP dikirim (jalur keselamatan tidak
   * antre di belakang order normal); pending normal di belakangnya tetap
   * ditahan. Pending open/unknown melewati ambang umur = FATAL eskalasi.
   * Return true bila order NORMAL/pace harus diblokir tick ini (flatten
   * keselamatan tidak pernah diblokir return ini — lihat tick/haltTick).
   * F1: helper orders gagal (500/parse rusak) BUKAN throw yang memacetkan
   * flatten: status venue tidak diketahui, jadi pending normal ditahan +
   * blocked, tapi pending flatten yang lolos validatePendingEntry tetap
   * dikirim ulang payload+id SAMA persis (idempotent venue; pengecualian
   * reject-breaker yang sudah ada). Error orders dicatat lastReconcile.error
   * agar tick/seed tetap melaporkan helper-failed untuk order normal.
   */
  async reconcilePending(split, nowMs = Date.now()) {
    const { cfg, state } = this;
    if (cfg.dryRun) return false;
    let orders = [];
    let hasMore = false;
    let ordersError = null;
    try {
      ({ orders, hasMore } = parseOrdersPage(await this.client.getOrders()));
    } catch (err) {
      ordersError = err;
      const msg =
        `FATAL helper orders gagal (${err.message}) — status venue tidak diketahui: ` +
        'pending normal ditahan, pending flatten tervalidasi tetap dikirim ulang ' +
        'payload+id sama persis (idempotent, F1)';
      this.log(msg);
      pushHistory(state, { type: 'helper-failed', split, error: err.message });
    }
    const venueMax = maxTaggedN(orders, cfg.commit8);
    if (venueMax + 1 > state.nextOrderN) {
      this.log(`nextOrderN diselaraskan dari venue: ${state.nextOrderN} -> ${venueMax + 1}`);
      state.nextOrderN = venueMax + 1;
    }
    if (hasMore) {
      this.log('FATAL orders venue has_more=true: seed nextOrderN bisa tidak lengkap — order baru diblokir sampai operator verifikasi pagination helper');
      pushHistory(state, { type: 'orders-has-more' });
    }
    const known = new Map();
    for (const o of orders) {
      if (o.clientOrderId && !known.has(o.clientOrderId)) known.set(o.clientOrderId, o);
    }

    const remaining = [];
    let blockedResend = false;
    let quarantined = 0;
    let duplicatesDropped = 0;
    const openPending = [];
    const seenIds = new Set();
    // Satu percobaan flatten per simbol per reconcile: flatten kedua
    // (id beda) simbol sama ditahan di journal, bukan dikirim dobel,
    // bila yang pertama placed/open/ambiguous tick ini.
    const flattenAttemptedSymbols = new Set();
    for (const entry of state.pendingOrders) {
      // R5 dedupe sebelum validasi/hitung/kirim apa pun.
      if (entry && typeof entry.clientOrderId === 'string') {
        if (seenIds.has(entry.clientOrderId)) {
          duplicatesDropped += 1;
          const msg =
            `FATAL pending duplikat ${entry.clientOrderId} dibuang (dedupe R5): ` +
            'tidak dikirim ulang, tidak dihitung fill/turnover dobel';
          this.log(msg);
          pushHistory(state, { type: 'pending-duplicate-dropped', clientOrderId: entry.clientOrderId, error: msg });
          continue;
        }
        seenIds.add(entry.clientOrderId);
      }
      const invalid = this.validatePendingEntry(entry);
      if (invalid) {
        this.quarantine(entry, invalid);
        quarantined += 1;
        continue;
      }
      const n = Number(RACE_TAG_RE.exec(entry.clientOrderId)[2]);
      if (n >= state.nextOrderN) state.nextOrderN = n + 1;

      const venueOrder = known.get(entry.clientOrderId);
      if (venueOrder) {
        const cls = classifyOrderStatus(venueOrder.status);
        if (cls === 'filled') {
          this.countPlaced(entry);
          this.noteFlattenFilled(entry, slotIdOf(nowMs, cfg.race, cfg.rebalanceMinutes));
          if (this.isFlattenEntry(entry)) flattenAttemptedSymbols.add(entry.symbol);
          this.log(`pending ${entry.clientOrderId} filled di venue (${venueOrder.status}) — dicatat`);
        } else if (cls === 'failed') {
          this.countFailed(entry, `status venue ${venueOrder.status}`);
          this.log(`pending ${entry.clientOrderId} ${venueOrder.status} di venue — dicatat failed, bukan fill`);
        } else {
          remaining.push(entry);
          blockedResend = true;
          openPending.push(entry.clientOrderId);
          if (this.isFlattenEntry(entry)) flattenAttemptedSymbols.add(entry.symbol);
          this.log(`pending ${entry.clientOrderId} status venue ${venueOrder.status ?? 'tidak dikenal'} — belum fill, journal dipertahankan, order normal diblokir (flatten keselamatan tetap jalan)`);
          this.alertStalePending(entry, nowMs, venueOrder.status ?? 'unknown');
        }
        continue;
      }
      if (split !== 1 && split !== 2) { remaining.push(entry); continue; }
      // F1: orders tidak diketahui -> normal ditahan (bisa saja sudah
      // landed; kirim ulang normal tanpa cek venue dilarang), flatten
      // tervalidasi lanjut ke kirim ulang idempotent di bawah.
      if (ordersError && !this.isFlattenEntry(entry)) {
        remaining.push(entry);
        blockedResend = true;
        this.log(`pending ${entry.clientOrderId} ditahan: helper orders gagal, status venue tidak diketahui`);
        this.alertStalePending(entry, nowMs, 'orders-helper-gagal');
        continue;
      }
      if (this.isFlattenEntry(entry) && flattenAttemptedSymbols.has(entry.symbol)) {
        remaining.push(entry);
        blockedResend = true;
        this.log(`pending flatten ${entry.clientOrderId} ditahan: flatten ${entry.symbol} sudah dicoba tick ini, anti-duplikat per simbol`);
        continue;
      }
      // R2: hanya pending normal yang antre di belakang open/ambiguous;
      // pending flatten keselamatan tetap dikirim sekarang juga.
      if (blockedResend && entry.reason !== 'flatten-drawdown-stop') {
        remaining.push(entry);
        continue;
      }
      if (state.rejectBreaker && entry.reason !== 'flatten-drawdown-stop') {
        remaining.push(entry);
        blockedResend = true;
        this.log(`pending ${entry.clientOrderId} ditahan reject breaker`);
        continue;
      }
      if (this.killActive()) { remaining.push(entry); blockedResend = true; this.log(`pending ${entry.clientOrderId} ditahan kill switch tengah batch`); continue; }
      try {
        const ack = await this.client.placePayload(entry.payload);
        const cls = this.classifyAck(entry, ack);
        if (cls === 'placed') {
          this.countPlaced(entry);
          this.noteFlattenFilled(entry, slotIdOf(nowMs, cfg.race, cfg.rebalanceMinutes));
          if (this.isFlattenEntry(entry)) flattenAttemptedSymbols.add(entry.symbol);
          this.log(`pending ${entry.clientOrderId} terkirim ulang (idempotent)`);
        } else if (cls === 'failed') {
          this.countFailed(entry, `ack status ${ackOrderStatus(ack.body)}`);
          this.log(`pending ${entry.clientOrderId} ack ${ackOrderStatus(ack.body)} — failed, bukan fill`);
        } else {
          remaining.push(entry);
          blockedResend = true;
          openPending.push(entry.clientOrderId);
          if (this.isFlattenEntry(entry)) flattenAttemptedSymbols.add(entry.symbol);
          this.log(`pending ${entry.clientOrderId} ack ${ackOrderStatus(ack.body)} — belum fill, journal dipertahankan`);
          this.alertStalePending(entry, nowMs, ackOrderStatus(ack.body) ?? 'unknown');
        }
      } catch (err) {
        if (err instanceof HelperError && err.status !== null && err.status < 500 && err.status !== 429 && err.status !== 409 && err.status !== 408) {
          this.countFailed(entry, err.message);
          this.log(`pending ${entry.clientOrderId} ditolak definitif HTTP ${err.status}: ${err.message}`);
        } else {
          remaining.push(entry);
          blockedResend = true;
          if (this.isFlattenEntry(entry)) flattenAttemptedSymbols.add(entry.symbol);
          this.log(`pending ${entry.clientOrderId} masih tersangkut: ${err.message}`);
        }
      }
    }
    state.pendingOrders = remaining;
    this.save();
    const blocked = blockedResend || quarantined > 0 || hasMore || Boolean(ordersError);
    this.lastReconcile = {
      blocked, quarantined, hasMore, openPending, duplicatesDropped,
      error: ordersError ? ordersError.message : null,
    };
    return blocked;
  }

  /**
   * Harga tick ini. Dry: simulasi lokal. Live: Kraken + bad-print guard —
   * lompatan >60% dari sampel terakhir ditahan satu tick; tick berikut
   * harga serupa mengonfirmasi gerakan asli, harga kembali normal =
   * bad print dibuang. Sampel vol tidak diracuni print pertama.
   */
  async fetchPrices(nowMs) {
    const { cfg, state } = this;
    if (cfg.dryRun) {
      return Object.fromEntries(cfg.symbols.map((s) => [s, this.priceFn(s, nowMs)]));
    }
    const prices = await fetchKrakenPrices(cfg, { fetchImpl: this.fetchImpl });
    const jumping = [];
    for (const s of cfg.symbols) {
      const samples = priceSamples(state, s).filter((p) => p.t > 0);
      const last = samples.at(-1);
      if (!last) continue;
      const ratio = prices[s] / last.price;
      if (ratio > 1.6 || ratio < 0.625) jumping.push(s);
    }
    if (jumping.length === 0) {
      state.feedSuspect = null;
      return prices;
    }
    const suspect = state.feedSuspect || {};
    const confirmed = jumping.every((s) => {
      const prev = suspect[s];
      return prev && nowMs - prev.at <= 2 * 3_600_000 &&
        Math.abs(prices[s] - prev.price) / prev.price <= 0.15;
    });
    if (confirmed) {
      this.log(`lompatan harga ${jumping.join(',')} terkonfirmasi tick berikut — diterima sebagai gerakan asli`);
      state.feedSuspect = null;
      return prices;
    }
    state.feedSuspect = Object.fromEntries(
      jumping.map((s) => [s, { price: prices[s], at: nowMs }]),
    );
    this.save();
    throw new Error(
      `bad-print tersangka ${jumping.map((s) => `${s}=${prices[s]}`).join(', ')} ` +
      'lompat >60% dari sampel terakhir — nol order tick ini, menunggu konfirmasi tick berikut',
    );
  }

  async fetchEquityPositions(prices) {
    const { cfg, state } = this;
    if (cfg.dryRun) {
      return { equity: this.simEquity(prices), positions: { ...state.sim.positions }, exactQty: {} };
    }
    const equity = parseAccountEquity(await this.client.getAccount());
    const { positions, exactQty } = parsePositions(await this.client.getPositions());
    return { equity, positions, exactQty };
  }

  /**
   * F2 jalur halt: positions diambil INDEPENDEN dari account (positions
   * dulu). Halt sudah diketahui, flatten qty-exact hanya butuh positions;
   * account gagal tidak boleh memacetkannya. Account gagal + posisi
   * terbuka -> equity fallback peakEquity / nilai posisi / simEquity
   * (hanya penyebut turnover planOrders di jalur stop, bukan sizing).
   * Account gagal + posisi kosong -> throw: pace TIDAK jalan di atas
   * equity fallback. Positions gagal -> throw apa pun account-nya.
   * Non-halt tetap fetchEquityPositions: drawdown tak diketahui tanpa
   * account, itu helper-failed yang benar.
   */
  async fetchHaltEquityPositions(prices) {
    const { cfg, state } = this;
    if (cfg.dryRun) return this.fetchEquityPositions(prices);
    const { positions, exactQty } = parsePositions(await this.client.getPositions());
    try {
      const equity = parseAccountEquity(await this.client.getAccount());
      return { equity, positions, exactQty, accountError: null };
    } catch (err) {
      const openValue = Object.entries(positions)
        .reduce((sum, [sym, qty]) => sum + qty * (prices[sym] || 0), 0);
      const hasOpen = Object.values(positions).some((qty) => qty > 0);
      if (!hasOpen) throw err;
      const equity = (state.peakEquity > 0 ? state.peakEquity : 0) ||
        (openValue > 0 ? openValue : 0) || cfg.simEquityUsd;
      const msg =
        `FATAL halt: helper account gagal (${err.message}) tapi positions terbaca — ` +
        `flatten qty-exact tetap jalan, equity fallback $${equity.toFixed(2)} ` +
        '(peakEquity/nilai posisi; turnover jalur stop kosmetik, F2)';
      this.log(msg);
      pushHistory(state, { type: 'helper-failed', error: msg });
      return { equity, positions, exactQty, accountError: err };
    }
  }

  samplePrices(prices, nowMs) {
    for (const s of this.cfg.symbols) {
      if (prices[s] > 0) pushPrice(this.state, s, prices[s], nowMs);
    }
    this.state.lastPriceSampleMs = nowMs;
  }

  /** Pace halt mendesak? Defisit fills vs sisa slot race (QC-05). */
  haltPaceCount(slotId) {
    const deficit = safeFillsTotal(this.cfg) - this.totalFills();
    if (deficit <= 0) return 0;
    const totalSlots = this.slotsPerSplit() * 2;
    const slotsRemaining = Math.max(0, totalSlots - slotId);
    if (slotsRemaining === 0) return 0;
    // Mulai cukup dini (sisa slot <= 2,5x defisit) agar feed gagal
    // sesekali tidak menggugurkan gate, tapi tidak mengganggu halt awal.
    if (slotsRemaining > deficit * 2.5) return 0;
    return Math.min(6, Math.ceil(deficit / Math.max(1, Math.floor(slotsRemaining / 2))));
  }

  /**
   * Rencanakan + journal + kirim order satu slot. Journal + slot ditandai
   * + disimpan SEBELUM kirim apa pun: crash sesudah titik ini direkonsiliasi
   * restart dengan payload+id sama persis.
   */
  async planAndSend({ nowMs, split, slotId, prices, equity, positions, exactQty, exposure, action, paceCountOverride }) {
    const { cfg, state } = this;
    // R2 anti-duplikat flatten: simbol yang sudah punya pending flatten
    // (direkonsiliasi/dikirim ulang tick ini) tidak di-plan flatten kedua
    // dengan n baru — satu sell ekonomi per posisi, journal lama yang jalan.
    // F1/cheap: anti-duplikat ini hanya menekan PLAN baru; kirim ulang
    // pending flatten itu sendiri di reconcilePending tidak pernah ditekan.
    // Simbol yang flatten-nya filled/placed di slot yang sama juga covered:
    // positions tick ini bisa basi, jangan sell kedua. Slot berikut
    // positions segar yang menentukan retry.
    let planPositions = positions;
    if (action === 'stop') {
      const covered = new Set(
        state.pendingOrders
          .filter((p) => p.reason === 'flatten-drawdown-stop' && p.side === 'sell')
          .map((p) => p.symbol),
      );
      for (const [symbol, filledSlot] of this.flattenFilledSlot) {
        if (filledSlot === slotId) covered.add(symbol);
      }
      if (covered.size > 0) {
        planPositions = Object.fromEntries(
          Object.entries(positions).filter(([s]) => !covered.has(s)),
        );
        const skipped = [...covered].filter((s) => (positions[s] || 0) > 0);
        if (skipped.length > 0) {
          this.log(`flatten ${skipped.join(',')} sudah pending/filled slot ini — tidak plan duplikat, journal lama yang jalan`);
        }
      }
    }
    const plan = planOrders({
      equity, prices, positions: planPositions, exposure, action,
      fillsInSplit: state.fillsBySplit[split] || 0,
      totalFills: this.totalFills(),
      split,
      elapsedFrac: splitElapsedFrac(nowMs, cfg.race),
      slotsRemainingInSplit: this.slotsPerSplit() - (slotId % this.slotsPerSplit()),
      turnoverUsedFrac: equity > 0 ? state.turnoverNotionalUsd / equity : 0,
      cfg, slotId, paceCountOverride,
    });

    // Bangun SEMUA payload dulu dengan n tentatif: bila satu payload gagal
    // validasi (mis. cap), state belum termutasi (n/pending/slot utuh),
    // bukan throw di tengah journal yang diulang cron selamanya (R6).
    const journal = [];
    let tentativeN = state.nextOrderN;
    for (const order of plan.orders) {
      const clientOrderId = `mf1.${cfg.commit8}.${tentativeN}`;
      tentativeN += 1;
      const prepared = { ...order };
      if (order.side === 'sell') {
        // Qty tidak pernah melebihi holding; close penuh = qty persis positions.
        prepared.quantity = Math.min(order.quantity, order.positionQty || order.quantity);
        if (order.flatten && exactQty[order.symbol]) {
          prepared.quantityExact = exactQty[order.symbol];
          // quantity entri diselaraskan ke qty exact agar validasi pending lolos.
          prepared.quantity = Number(exactQty[order.symbol]);
        }
      }
      const payload = buildOrderPayload(prepared, cfg, clientOrderId);
      const entry = {
        clientOrderId,
        payload,
        slotId,
        split,
        symbol: order.symbol,
        side: order.side,
        notionalUsd: order.notionalUsd,
        quantity: order.side === 'buy'
          ? Number(payload.notional) / order.priceRef
          : prepared.quantity,
        priceRef: order.priceRef,
        reason: order.reason,
        createdAt: new Date(nowMs).toISOString(),
      };
      journal.push(entry);
    }
    // Commit journal + n + slot, simpan SEBELUM kirim apa pun.
    state.nextOrderN = tentativeN;
    state.pendingOrders.push(...journal);
    if (!state.processedSlots.includes(slotId)) state.processedSlots.push(slotId);
    if (action === 'stop') {
      // Halt lama dipertahankan alasannya: equity retry bisa fallback
      // (F2 account gagal), bukan bukti drawdown baru.
      if (!state.halted) {
        state.haltReason =
          `drawdown stop di slot ${slotId} (equity ${equity.toFixed(2)}, peak ${(state.peakEquity || equity).toFixed(2)})`;
      }
      state.halted = true;
      state.lastFlattenSlot = slotId;
    }
    this.save();

    const placed = [];
    for (const entry of journal) {
      if (this.killActive()) { this.log(`kill switch tengah batch: order ${entry.clientOrderId} dan sisanya tidak dikirim, journal dipertahankan`); break; }
      try {
        const ack = await this.client.placePayload(entry.payload);
        const cls = this.classifyAck(entry, ack);
        if (cls === 'placed') {
          state.pendingOrders = state.pendingOrders.filter((p) => p.clientOrderId !== entry.clientOrderId);
          this.countPlaced(entry);
          this.noteFlattenFilled(entry, slotId);
          placed.push({ ...entry, ackStatus: ack.status });
          if (cfg.dryRun) {
            // Asumsi simulasi: fill penuh di harga referensi, tanpa fee/slippage.
            const signedQty = entry.side === 'buy' ? entry.quantity : -entry.quantity;
            state.sim.positions[entry.symbol] = (state.sim.positions[entry.symbol] || 0) + signedQty;
            if (Math.abs(state.sim.positions[entry.symbol]) < 1e-12) {
              state.sim.positions[entry.symbol] = 0;
            }
            state.sim.cashUsd -= signedQty * entry.priceRef;
          }
        } else if (cls === 'failed') {
          state.pendingOrders = state.pendingOrders.filter((p) => p.clientOrderId !== entry.clientOrderId);
          this.countFailed(entry, `ack status ${ackOrderStatus(ack.body)}`);
          this.log(`order ${entry.clientOrderId} ack ${ackOrderStatus(ack.body)} — failed, bukan fill`);
        } else {
          // Open: journal dipertahankan, tidak dihitung fill (QC-03).
          this.log(`order ${entry.clientOrderId} ack ${ackOrderStatus(ack.body)} — belum fill, journal dipertahankan`);
        }
        this.save();
        if (state.rejectBreaker) break;
      } catch (err) {
        if (err instanceof HelperError && err.status !== null && err.status < 500 && err.status !== 429 && err.status !== 409 && err.status !== 408) {
          // Penolakan definitif (mis. cash_only, invalid): buang dari journal.
          state.pendingOrders = state.pendingOrders.filter((p) => p.clientOrderId !== entry.clientOrderId);
          this.countFailed(entry, err.message);
          this.log(`order ditolak ${entry.clientOrderId}: ${err.message}`);
          this.save();
          if (state.rejectBreaker) break;
        } else {
          // 429/5xx/ambiguous: pending dipertahankan, berhenti kirim sisanya.
          // Tick cron berikut merekonsiliasi payload+id yang sama persis.
          this.log(`order tersangkut ${entry.clientOrderId}: ${err.message} — pending dipertahankan`);
          pushHistory(state, { type: 'order-pending', slotId, clientOrderId: entry.clientOrderId, error: err.message });
          this.save();
          break;
        }
      }
    }

    pushHistory(state, {
      type: 'tick', slotId, split, equity, exposure, action,
      orders: placed.map((o) => `${o.side} ${o.symbol} $${(o.notionalUsd || 0).toFixed(2)} ${o.clientOrderId} (${o.reason})`),
      notes: plan.notes,
    });
    this.save();
    this.log(
      `slot ${slotId} split ${split} equity $${equity.toFixed(2)} exposure ${(exposure * 100).toFixed(1)}% ` +
      `orders ${placed.length} pending ${state.pendingOrders.length} fills total ${this.totalFills()} ` +
      `turnover total $${state.turnoverNotionalUsd.toFixed(2)} nextN ${state.nextOrderN}`,
    );
    return { action: 'tick', split, slotId, equity, exposure, orders: placed, notes: plan.notes };
  }

  /**
   * R3: seed nextOrderN + cek has_more dari venue sebelum order baru di
   * jalur halt (pending kosong pun). reconcileState {attempted, blocked}
   * dari tick: bila tick sudah reconcile pending, seed sudah terjadi.
   * Return blocked (order normal/pace diblokir); flatten tetap jalan
   * dengan n hasil seed. Helper orders gagal: blocked=true + FATAL log,
   * flatten tetap dicoba dengan n state persisten (keselamatan dulu).
   */
  async seedVenueBeforeOrder(split, nowMs, reconcileState) {
    if (this.cfg.dryRun || reconcileState.attempted) return reconcileState.blocked;
    reconcileState.attempted = true;
    try {
      reconcileState.blocked = await this.reconcilePending(split, nowMs);
      if (this.lastReconcile?.error) {
        // F1: orders gagal dicatat reconcile (flatten pending tetap
        // dikirim ulang di sana); seed n tidak lengkap, pace diblokir.
        reconcileState.error = new Error(this.lastReconcile.error);
        this.log('seed venue tidak lengkap (orders gagal): pace diblokir, flatten tetap dicoba n state');
      }
    } catch (err) {
      reconcileState.blocked = true;
      reconcileState.error = err;
      this.log(`FATAL seed venue jalur halt gagal, pace diblokir, flatten tetap dicoba n state: ${err.message}`);
      pushHistory(this.state, { type: 'helper-failed', split, error: err.message });
      this.save();
    }
    return reconcileState.blocked;
  }

  /** Tick saat halted: retry flatten sisa posisi / pace min-fills (QC-02/05).
   * R2/R3: flatten tidak diblokir pending open/has_more/karantina; pace
   * diblokir ketiganya; seed venue selalu sebelum order baru. */
  async haltTick(nowMs, split, slotId, alreadyProcessed, sampleDue, reconcileState = { attempted: false, blocked: false }) {
    const { cfg, state } = this;
    const paceCount = alreadyProcessed ? 0 : this.haltPaceCount(slotId);
    if (alreadyProcessed && !sampleDue && state.lastFlattenSlot === slotId) {
      return { action: 'halted', split, slotId, reason: state.haltReason, orders: [] };
    }
    let prices = null;
    let feedError = null;
    try {
      prices = await this.fetchPrices(nowMs);
    } catch (err) {
      feedError = err;
      // Flatten sell qty-exact tidak butuh harga segar: pakai sampel terakhir.
      prices = Object.fromEntries(cfg.symbols.map((s) => {
        const samples = priceSamples(state, s).filter((p) => p.t > 0);
        return [s, samples.at(-1)?.price || 0];
      }));
    }
    if (!feedError && sampleDue) this.samplePrices(prices, nowMs);

    let equity; let positions; let exactQty;
    try {
      // F2: positions independen account; account gagal + posisi terbuka
      // = equity fallback, flatten qty-exact tetap jalan di bawah.
      ({ equity, positions, exactQty } = await this.fetchHaltEquityPositions(prices));
    } catch (err) {
      this.log(`halt: helper account/positions gagal: ${err.message}`);
      this.save();
      return { action: 'helper-failed', split, slotId, reason: err.message, orders: [] };
    }
    const openSymbols = cfg.symbols.filter((s) => (positions[s] || 0) > 0);
    if (openSymbols.length > 0) {
      if (state.lastFlattenSlot === slotId && alreadyProcessed) {
        this.save();
        return { action: 'halted', split, slotId, reason: state.haltReason, orders: [] };
      }
      // R3 seed dulu (n dari venue + has_more), R2 flatten tetap jalan
      // walau blocked/has_more — dengan n hasil seed, bukan n state basi.
      await this.seedVenueBeforeOrder(split, nowMs, reconcileState);
      this.log(`halt: retry flatten sisa posisi ${openSymbols.join(',')}`);
      return this.planAndSend({
        nowMs, split, slotId, prices, equity, positions, exactQty,
        exposure: 0, action: 'stop',
      });
    }
    if (paceCount > 0 && !state.rejectBreaker) {
      if (feedError) {
        this.log(`halt pace menunggu feed: ${feedError.message}`);
        this.save();
        return { action: 'feed-failed', split, slotId, reason: feedError.message, orders: [] };
      }
      // R3: pace halt order BARU — wajib seed + has_more/open/karantina
      // memblokir pace (flatten di atas pengecualiannya).
      const blocked = await this.seedVenueBeforeOrder(split, nowMs, reconcileState);
      if (blocked) {
        const action = this.lastReconcile?.quarantined > 0 ? 'pending-quarantined' : 'pending-blocked';
        this.log('halt pace diblokir pending open/has_more/karantina — nol order pace tick ini');
        this.save();
        return { action, split, slotId, orders: [] };
      }
      this.log(`halt: pace ${paceCount} order sangat kecil demi min fills (total ${this.totalFills()}/${safeFillsTotal(cfg)})`);
      return this.planAndSend({
        nowMs, split, slotId, prices, equity, positions, exactQty,
        exposure: 0, action: 'pace-only', paceCountOverride: paceCount,
      });
    }
    this.save();
    return { action: 'halted', split, slotId, reason: state.haltReason, orders: [] };
  }

  async tick(nowMs = Date.now()) {
    const { cfg, state } = this;
    // R1: tombstone state corrupt — live ditolak selamanya di tick juga
    // (bukan hanya main), sampai operator reset eksplisit manual.
    if (cfg.live && state.recoveredFromCorrupt) {
      const reason =
        `state corrupt tombstone: ${state.haltReason || 'recoveredFromCorrupt=true'} ` +
        'Live ditolak sampai operator reset eksplisit.';
      this.log(`FATAL ${reason}`);
      return { action: 'state-corrupt', split: splitOf(nowMs, cfg.race), reason, orders: [] };
    }
    const split = splitOf(nowMs, cfg.race);
    if (split === 0) return { action: 'wait-before-race', split, orders: [] };
    if (split === 3) {
      // Sesudah race: rekonsiliasi catatan saja, nol kirim ulang.
      if (cfg.live && state.pendingOrders.length > 0) {
        try { await this.reconcilePending(split, nowMs); } catch (err) { this.log(`reconcile akhir gagal: ${err.message}`); }
      }
      return { action: 'race-over', split, orders: [] };
    }
    if (this.killActive()) {
      this.log('KILL SWITCH aktif — tidak ada order.');
      return { action: 'kill-switch', split, orders: [] };
    }
    if (state.commit8 && state.commit8 !== cfg.commit8 &&
        (state.ordersPlaced > 0 || state.pendingOrders.length > 0)) {
      const reason = `commit8 state ${state.commit8} != config ${cfg.commit8} sesudah order ter-tag — order baru ditolak`;
      this.log(reason);
      return { action: 'commit8-mismatch', split, reason, orders: [] };
    }
    state.commit8 = cfg.commit8;

    const slotId = slotIdOf(nowMs, cfg.race, cfg.rebalanceMinutes);
    const alreadyProcessed = state.processedSlots.includes(slotId);
    const sampleDue = nowMs - (state.lastPriceSampleMs || 0) >= cfg.priceSampleMinutes * 60_000;

    // QC-01 + R2: pending direkonsiliasi SEBELUM early-return slot/feed/halt.
    // Blocked (open/unknown/has_more/karantina/helper orders gagal) hanya
    // memblokir order normal/pace — TIDAK return di sini, karena drawdown
    // flatten keselamatan di bawah wajib tetap dievaluasi + dijalankan.
    const reconcileState = { attempted: false, blocked: false, error: null };
    if (cfg.live && state.pendingOrders.length > 0) {
      reconcileState.attempted = true;
      try {
        reconcileState.blocked = await this.reconcilePending(split, nowMs);
        if (this.lastReconcile?.error) {
          // F1: orders gagal, pending flatten tervalidasi sudah dikirim
          // ulang di reconcile; order normal tetap helper-failed.
          reconcileState.error = new Error(this.lastReconcile.error);
          this.save();
        }
      } catch (err) {
        reconcileState.blocked = true;
        reconcileState.error = err;
        this.log(`reconcile pending gagal, order normal diblokir, flatten keselamatan tetap dievaluasi: ${err.message}`);
        pushHistory(state, { type: 'helper-failed', slotId, split, error: err.message });
        this.save();
      }
    }

    if (state.halted) {
      return this.haltTick(nowMs, split, slotId, alreadyProcessed, sampleDue, reconcileState);
    }

    if (alreadyProcessed && !sampleDue && !reconcileState.blocked) {
      return { action: 'slot-sudah-diproses', split, slotId, orders: [] };
    }

    // Harga: dry-run simulasi lokal (nol jaringan/helper); live Kraken publik.
    // Feed gagal + tidak blocked = nol order, slot tidak ditandai (perilaku
    // lama). Feed gagal + blocked: tetap evaluasi keselamatan dengan harga
    // sampel terakhir (flatten qty-exact tidak butuh harga segar, R2).
    let prices = null;
    let feedError = null;
    try {
      prices = await this.fetchPrices(nowMs);
      for (const s of cfg.symbols) {
        if (!(prices[s] > 0)) throw new Error(`harga ${s} tidak valid`);
      }
    } catch (err) {
      feedError = err;
      if (!reconcileState.blocked) {
        this.log(`feed gagal, nol order baru: ${err.message}`);
        pushHistory(state, { type: 'feed-failed', slotId, split, error: err.message });
        this.save();
        return { action: 'feed-failed', split, slotId, reason: err.message, orders: [] };
      }
      this.log(`feed gagal saat pending blocked: evaluasi flatten keselamatan saja: ${err.message}`);
      prices = Object.fromEntries(cfg.symbols.map((s) => {
        const samples = priceSamples(state, s).filter((p) => p.t > 0);
        return [s, samples.at(-1)?.price || 0];
      }));
    }
    if (!feedError && sampleDue) this.samplePrices(prices, nowMs);
    if (alreadyProcessed && !reconcileState.blocked) {
      this.save();
      return { action: 'slot-sudah-diproses', split, slotId, sampled: sampleDue, orders: [] };
    }

    // Live: seed nomor tag dari venue + cek has_more sebelum order baru
    // (pending kosong pun; jalur halt seed di haltTick, R3). Blocked dari
    // seed juga hanya memblokir order normal, bukan flatten di bawah.
    if (cfg.live && !reconcileState.attempted) {
      await this.seedVenueBeforeOrder(split, nowMs, reconcileState);
    }

    // Equity + posisi (wajib buat drawdown/flatten walau blocked).
    let positions; let exactQty = {}; let equity;
    try {
      ({ equity, positions, exactQty } = await this.fetchEquityPositions(prices));
    } catch (err) {
      this.log(`helper account/positions gagal, nol order: ${err.message}`);
      pushHistory(state, { type: 'helper-failed', slotId, split, error: err.message });
      this.save();
      return { action: 'helper-failed', split, slotId, reason: err.message, orders: [] };
    }

    const vols = cfg.symbols
      .map((s) => realizedVolDailyFromSamples(priceSamples(state, s)))
      .filter((v) => v !== null);
    const avgVol = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : null;
    const exposure = exposureForVol(avgVol, cfg);

    state.peakEquity = Math.max(state.peakEquity || equity, equity);
    const action = drawdownAction(equity, state.peakEquity, cfg);

    if (action !== 'stop') {
      // Bukan keselamatan: semua blokir lama berlaku penuh.
      if (reconcileState.blocked) {
        this.save();
        if (reconcileState.error) {
          return {
            action: 'helper-failed', split, slotId,
            reason: reconcileState.error.message, orders: [],
          };
        }
        const blockedAction = this.lastReconcile?.quarantined > 0
          ? 'pending-quarantined' : 'pending-blocked';
        return { action: blockedAction, split, slotId, orders: [] };
      }
      if (feedError) {
        this.save();
        return { action: 'feed-failed', split, slotId, reason: feedError.message, orders: [] };
      }
      if (alreadyProcessed) {
        this.save();
        return { action: 'slot-sudah-diproses', split, slotId, sampled: sampleDue, orders: [] };
      }
      // Reject breaker: berhenti order baru, kecuali flatten keselamatan.
      if (state.rejectBreaker) {
        this.log('reject breaker aktif — order baru ditahan (reset manual di state sesudah penyebab beres)');
        this.save();
        return { action: 'reject-breaker', split, slotId, orders: [] };
      }
    } else if (reconcileState.blocked || feedError || alreadyProcessed) {
      // R2: drawdown stop menembus pending-blocked/has_more/karantina/
      // feed-mati/slot-sudah-diproses — flatten keselamatan tetap jalan
      // (planAndSend anti-duplikat pending flatten per simbol).
      this.log(
        'drawdown stop: flatten keselamatan jalan walau ' +
        `${reconcileState.blocked ? 'pending blocked/has_more/karantina ' : ''}` +
        `${feedError ? 'feed gagal ' : ''}${alreadyProcessed ? 'slot sudah diproses' : ''}`,
      );
    }

    return this.planAndSend({
      nowMs, split, slotId, prices, equity, positions, exactQty, exposure, action,
    });
  }

  summary() {
    const s = this.state;
    return {
      ordersPlaced: s.ordersPlaced,
      ordersTagged: s.ordersTagged,
      taggedRatio: s.ordersPlaced ? s.ordersTagged / s.ordersPlaced : null,
      ordersFailed: s.ordersFailed,
      pendingOrders: s.pendingOrders.length,
      quarantinedOrders: (s.quarantinedOrders || []).length,
      rejectStreak: s.rejectStreak || 0,
      rejectBreaker: Boolean(s.rejectBreaker),
      commit8: s.commit8,
      nextOrderN: s.nextOrderN,
      fillsBySplit: s.fillsBySplit,
      fillsTotal: this.totalFills(),
      turnoverNotionalUsd: Number(s.turnoverNotionalUsd.toFixed(2)),
      halted: s.halted,
      haltReason: s.haltReason,
    };
  }
}

export async function simulateRace(cfg, opts = {}) {
  const simCfg = {
    ...cfg, live: false, dryRun: true, stateFile: null, killFile: null,
    killSwitch: false, lockFile: null,
  };
  const client = new PredictedClient(simCfg);
  const bot = new Bot(simCfg, client, defaultState(cfg.simEquityUsd), {
    persist: false, log: opts.log || (() => {}), priceFn: opts.priceFn,
  });
  const stepMs = cfg.rebalanceMinutes * 60_000;
  for (let t = cfg.race.startMs; t < cfg.race.endMs; t += stepMs) {
    await bot.tick(t);
  }
  const endPrices = Object.fromEntries(
    cfg.symbols.map((s) => [s, bot.priceFn(s, cfg.race.endMs - 1)]),
  );
  return { ...bot.summary(), simFinalEquityUsd: Number(bot.simEquity(endPrices).toFixed(2)) };
}

async function main() {
  const args = process.argv.slice(2);
  const cfg = loadConfig();
  console.log('konfigurasi:', JSON.stringify(redactedSummary(cfg)));
  console.log(
    `race ${new Date(cfg.race.startMs).toISOString()} s/d ${new Date(cfg.race.endMs).toISOString()} ` +
    '(19:00 WIB 22 Des s/d 19:00 WIB 23 Des 2026)',
  );

  if (args.includes('--simulate')) {
    const result = await simulateRace(cfg);
    console.log('SIMULASI dry-run (harga simulasi, bukan pasar asli):');
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cfg.live && !existsSync(cfg.helperPath)) {
    console.error(`LIVE ditolak: helper vault tidak ditemukan di ${cfg.helperPath}`);
    process.exit(2);
  }

  // Lock DULU baru loadState (QC-ULANG cheap): tidak ada jendela state basi
  // / tombstone ditulis dua proses bersamaan.
  let lock;
  try {
    lock = acquireLock(cfg.lockFile);
  } catch (err) {
    if (err instanceof LockHeldError) {
      console.log(err.message);
      return; // cron berikutnya mencoba lagi; bukan kegagalan
    }
    throw err;
  }
  const heartbeat = setInterval(() => lock.touch(), 60_000);
  heartbeat.unref?.();
  try {
    // R1: state corrupt -> loadState menulis tombstone persisten; live
    // exit 2 di run ini DAN semua cron berikut sampai operator reset
    // eksplisit manual. Lock dilepas finally di bawah.
    const state = loadState(cfg.stateFile, cfg.simEquityUsd);
    if (state.recoveredFromCorrupt) {
      console.error(`PERINGATAN: ${state.haltReason}`);
      if (cfg.live) {
        console.error(
          'LIVE ditolak: tombstone state corrupt persisten. Reset eksplisit operator: ' +
          'stop cron, cek orders/fills asli di venue, lalu hapus/ganti state.json manual ' +
          '(atau pulihkan nextOrderN/fills + recoveredFromCorrupt=false manual). ' +
          'Cron berikut tetap exit 2 sampai reset itu dilakukan.',
        );
        process.exitCode = 2;
        return;
      }
    }
    const bot = new Bot(cfg, new PredictedClient(cfg), state);
    if (args.includes('--once')) {
      const result = await bot.tick();
      console.log(JSON.stringify({
        ...result,
        orders: result.orders?.map((o) => o.clientOrderId) ?? [],
        summary: bot.summary(),
      }, null, 2));
      return;
    }

    let stopping = false;
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, () => { stopping = true; bot.save(); console.log(`${sig}: state disimpan, berhenti.`); });
    }
    while (!stopping) {
      try {
        const result = await bot.tick();
        // halted/pending/feed-failed tetap dipantau (retry flatten/pace/
        // reconcile); berhenti hanya keadaan final.
        // reject-breaker TIDAK menghentikan loop (QC-ULANG): reconcile +
        // flatten keselamatan sesudahnya wajib tetap dipantau/dijalankan.
        if (['race-over', 'kill-switch', 'commit8-mismatch', 'state-corrupt'].includes(result.action)) {
          console.log('Berhenti:', result.action, result.reason || '', JSON.stringify(bot.summary()));
          break;
        }
      } catch (err) {
        console.error('tick error:', err.message);
      }
      await new Promise((r) => setTimeout(r, cfg.pollSeconds * 1000));
    }
  } finally {
    clearInterval(heartbeat);
    lock.release();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error('FATAL:', err.message); process.exit(1); });
}
