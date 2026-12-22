#!/usr/bin/env node
// Bot low-turnover volatility-target untuk predicted-crypto-race-01.
//
// Satu tick (--once, dijalankan cron tiap 15 menit) melakukan:
//   1. Ambil lock eksklusif; proses lain jalan = tick ini dilewati.
//   2. Muat state; state korup/tombstone = berhenti, tidak reset diam-diam.
//   3. Kill switch (file KILL / PREDICTED_KILL=1) = nol order.
//   4. Rekonsiliasi journal pending ke orders venue SEBELUM order baru.
//      Pending yang belum terkonfirmasi tidak pernah dikirim ulang
//      dengan nomor tag yang sama; dia memblokir order baru sampai
//      venue memberi status jelas atau operator turun tangan.
//   5. Ambil harga Kraken publik; gagal = harga terakhir di state,
//      belum pernah ada harga = nol order.
//   6. Hitung exposure target dari volatilitas (clamp 5-20% equity),
//      rencanakan rebalance hanya bila deviasi melewati deadband,
//      tambah order pace kecil bila defisit fills split mendesak.
//   7. Setiap order: alokasikan n, journal pending + simpan state
//      SEBELUM kirim, kirim dengan tag mf1.<commit8>.<n>, catat ack.
//
// Dry-run adalah default: klien simulasi, nol jaringan ke venue, nol
// helper vault. Live hanya PREDICTED_LIVE=1 dan key hanya lewat helper.

import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HttpError,
  PredictedClient,
  isAmbiguous,
  isDefinitiveReject,
  makeClientTag,
  parseClientTag,
} from './client.mjs';
import { describeConfig, loadConfig } from './config.mjs';
import { checkPriceJumps, fetchKrakenPrices, midPrices } from './feed.mjs';
import { LockError, acquireLock } from './lock.mjs';
import {
  CorruptStateError,
  StateError,
  addTurnover,
  allocateOrderNumber,
  drawdownFraction,
  journalPending,
  loadState,
  pushHistory,
  recordFill,
  recordPriceSamples,
  recordReject,
  removePending,
  saveState,
  turnoverOn,
  updatePeakEquity,
} from './state.mjs';
import {
  exposureAfterDrawdown,
  grossExposure,
  paceNotional,
  planFlatten,
  planPaceOrders,
  planRebalance,
  portfolioVolDaily,
  splitInfo,
  targetExposure,
  paceOrdersNeeded,
  wibDayKey,
} from './strategy.mjs';

const FILLED_STATUSES = new Set(['filled', 'partially_filled']);
const DEAD_STATUSES = new Set(['rejected', 'cancelled', 'canceled', 'expired']);
const PENDING_ALERT_MS = 60 * 60_000;

export class Bot {
  constructor({
    config,
    client,
    fetchImpl = globalThis.fetch,
    nowFn = () => Date.now(),
    logger = console,
  } = {}) {
    if (!config) throw new Error('Bot butuh config dari loadConfig()');
    this.config = config;
    this.client = client ?? new PredictedClient({
      live: config.live,
      helperPath: config.helperPath,
      pythonPath: config.pythonPath,
      timeoutMs: config.helperTimeoutMs,
      simEquity: config.simEquityUsd,
    });
    this.fetchImpl = fetchImpl;
    this.nowFn = nowFn;
    this.logger = logger;
  }

  log(message) {
    this.logger.log?.(`[bot] ${message}`);
  }

  warn(message) {
    (this.logger.warn ?? this.logger.log)?.call(this.logger, `[bot] ${message}`);
  }

  async isKilled() {
    if (this.config.kill) return true;
    try {
      await access(this.config.killPath);
      return true;
    } catch {
      return false;
    }
  }

  // Satu tick penuh di bawah lock. Mengembalikan ringkasan aksi supaya
  // CLI/test bisa memeriksa tanpa mengorek log.
  async tick() {
    let release;
    try {
      release = await acquireLock(this.config.lockPath);
    } catch (err) {
      if (err instanceof LockError) {
        this.warn(err.message);
        return { action: 'locked', ordersPlaced: 0, fills: 0 };
      }
      throw err;
    }
    try {
      return await this.#tickLocked();
    } finally {
      await release();
    }
  }

  async #tickLocked() {
    const nowMs = this.nowFn();
    const { state, created } = await loadState(this.config.statePath, { nowMs });
    if (created) this.log(`state baru dibuat di ${this.config.statePath}`);
    if (state.recoveredFromCorrupt) {
      throw new StateError(
        'state adalah tombstone bekas korup; bot menolak jalan sampai operator '
        + 'mereset eksplisit sesudah memeriksa orders/fills venue',
      );
    }
    state.lastTickAt = new Date(nowMs).toISOString();

    if (await this.isKilled()) {
      this.warn('kill switch aktif; nol order tick ini');
      pushHistory(state, { event: 'killed' }, nowMs);
      await saveState(this.config.statePath, state, nowMs);
      return { action: 'killed', ordersPlaced: 0, fills: 0, state };
    }

    const reconcile = await this.#reconcilePending(state, nowMs);
    if (reconcile.blocked) {
      await saveState(this.config.statePath, state, nowMs);
      return {
        action: 'pending-blocked',
        ordersPlaced: 0,
        fills: reconcile.fills,
        pending: state.pending.length,
        state,
      };
    }

    const window = this.#raceWindow(nowMs);
    if (window !== 'open') {
      this.log(`di luar jendela race (${window}); hanya rekonsiliasi, nol order baru`);
      await saveState(this.config.statePath, state, nowMs);
      return { action: window, ordersPlaced: 0, fills: reconcile.fills, state };
    }

    const feed = await this.#loadPrices(state, nowMs);
    if (feed.held) {
      await saveState(this.config.statePath, state, nowMs);
      return { action: 'price-jump-held', ordersPlaced: 0, fills: reconcile.fills, state };
    }
    if (!feed.prices) {
      this.warn('tidak ada harga (feed gagal dan state belum punya harga); nol order');
      await saveState(this.config.statePath, state, nowMs);
      return { action: 'no-prices', ordersPlaced: 0, fills: reconcile.fills, state };
    }
    const prices = feed.prices;
    recordPriceSamples(state, prices, nowMs);

    const equity = await this.#loadEquity(state);
    await this.#syncHoldings(state);
    updatePeakEquity(state, equity);
    const drawdown = drawdownFraction(state, equity);

    const positionValues = {};
    for (const symbol of this.config.symbols) {
      const qty = state.holdings[symbol] ?? 0;
      positionValues[symbol] = qty > 0 ? qty * (prices[symbol] ?? 0) : 0;
    }
    const currentExposure = grossExposure(positionValues, equity);
    const volDaily = portfolioVolDaily(state.priceSamples, this.config.symbols);
    const baseExposure = targetExposure({ volDaily, config: this.config });
    const { exposure, mode } = exposureAfterDrawdown({
      exposure: baseExposure,
      drawdown,
      config: this.config,
    });
    this.log(
      `equity=$${equity.toFixed(2)} exposure=${(currentExposure * 100).toFixed(2)}% `
      + `target=${(exposure * 100).toFixed(2)}% vol=${volDaily === null ? 'n/a' : `${(volDaily * 100).toFixed(2)}%/hari`} `
      + `drawdown=${(drawdown * 100).toFixed(2)}% mode=${mode} feed=${feed.source}`,
    );

    const split = splitInfo(nowMs);
    const dayKey = wibDayKey(nowMs);
    const intents = this.#planIntents({
      state, equity, positionValues, prices, exposure, mode, split, dayKey,
    });
    if (intents.length === 0) {
      await saveState(this.config.statePath, state, nowMs);
      return {
        action: 'hold', ordersPlaced: 0, fills: reconcile.fills,
        exposure, currentExposure, split: split.key, state,
      };
    }

    const executed = await this.#executeIntents(state, intents, prices, nowMs, split);
    await saveState(this.config.statePath, state, nowMs);
    return {
      action: executed.stopped ? 'order-ambiguous' : 'traded',
      ordersPlaced: executed.placed,
      fills: reconcile.fills + executed.fills,
      exposure,
      currentExposure,
      split: split.key,
      state,
    };
  }

  #raceWindow(nowMs) {
    if (this.config.raceStartMs !== null && nowMs < this.config.raceStartMs) return 'before-race';
    if (this.config.raceEndMs !== null && nowMs >= this.config.raceEndMs) return 'after-race';
    return 'open';
  }

  // Rekonsiliasi journal pending melawan orders venue, sekaligus
  // menyelaraskan nextOrderN dari tag venue (restart dengan state lama
  // tidak boleh memakai ulang nomor yang sudah ada di venue).
  async #reconcilePending(state, nowMs) {
    let venueOrders;
    try {
      venueOrders = await this.client.getOrders();
    } catch (err) {
      if (state.pending.length > 0) {
        this.warn(`gagal membaca orders venue (${err.message}); pending belum jelas, order baru diblokir`);
        return { blocked: true, fills: 0 };
      }
      if (this.config.live) {
        this.warn(`gagal membaca orders venue (${err.message}); live tanpa kepastian = nol order baru`);
        return { blocked: true, fills: 0 };
      }
      return { blocked: false, fills: 0 };
    }

    for (const order of venueOrders) {
      const parsed = parseClientTag(order.clientOrderId);
      if (parsed && parsed.commit8 === this.config.commit8
          && parsed.n >= state.nextOrderN) {
        state.nextOrderN = parsed.n + 1;
        this.log(`nextOrderN diselaraskan dari venue menjadi ${state.nextOrderN}`);
      }
    }

    let fills = 0;
    let blocked = false;
    for (const entry of [...state.pending]) {
      const venue = venueOrders.find((o) => o.clientOrderId === entry.clientOrderId);
      const ageMs = nowMs - Date.parse(entry.journaledAt);
      if (!venue) {
        // Belum terlihat di venue: bisa belum sampai, bisa ack hilang.
        // Mengirim ulang nomor yang sama dilarang; blokir dan eskalasi.
        blocked = true;
        const level = ageMs > PENDING_ALERT_MS ? 'FATAL' : 'WARN';
        this.warn(
          `${level} pending ${entry.clientOrderId} tidak ada di venue `
          + `(umur ${Math.round(ageMs / 60_000)} mnt); tidak dikirim ulang, order baru diblokir`,
        );
        continue;
      }
      if (FILLED_STATUSES.has(venue.status)) {
        removePending(state, entry.clientOrderId);
        recordFill(state, splitInfo(Date.parse(entry.journaledAt)).key);
        fills += 1;
        this.log(`pending ${entry.clientOrderId} terkonfirmasi ${venue.status}; fill dicatat`);
      } else if (DEAD_STATUSES.has(venue.status)) {
        removePending(state, entry.clientOrderId);
        recordReject(state);
        this.warn(`pending ${entry.clientOrderId} berstatus ${venue.status}; journal dibersihkan`);
      } else {
        blocked = true;
        const level = ageMs > PENDING_ALERT_MS ? 'FATAL' : 'WARN';
        this.warn(
          `${level} pending ${entry.clientOrderId} masih ${venue.status ?? 'unknown'} di venue; `
          + 'order baru diblokir sampai jelas',
        );
      }
    }
    return { blocked, fills };
  }

  async #loadPrices(state, nowMs) {
    try {
      const quotes = await fetchKrakenPrices({
        baseUrl: this.config.krakenBaseUrl,
        symbols: this.config.symbols,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.config.feedTimeoutMs,
      });
      const prices = midPrices(quotes);
      const jumps = checkPriceJumps(prices, state.lastPrices);
      if (jumps.length > 0) {
        const hold = state.jumpHold;
        const confirmed = hold && jumps.every((jump) => {
          const heldPrice = hold.prices?.[jump.symbol];
          return Number.isFinite(heldPrice)
            && Math.abs(prices[jump.symbol] - heldPrice) / heldPrice < 0.05;
        });
        if (!confirmed) {
          state.jumpHold = { at: new Date(nowMs).toISOString(), prices };
          for (const jump of jumps) {
            this.warn(
              `lompatan harga ${jump.symbol} ${jump.previous} -> ${jump.current} `
              + `(${(jump.change * 100).toFixed(1)}%) ditahan satu tick menunggu konfirmasi`,
            );
          }
          return { held: true, prices: null, source: 'kraken-jump' };
        }
        this.log('lompatan harga terkonfirmasi tick kedua; diterima');
      }
      state.jumpHold = null;
      return { held: false, prices, source: 'kraken' };
    } catch (err) {
      const fallback = {};
      for (const symbol of this.config.symbols) {
        if (Number.isFinite(state.lastPrices[symbol]) && state.lastPrices[symbol] > 0) {
          fallback[symbol] = state.lastPrices[symbol];
        }
      }
      if (Object.keys(fallback).length === this.config.symbols.length) {
        this.warn(`feed Kraken gagal (${err.message}); memakai harga terakhir state`);
        return { held: false, prices: fallback, source: 'state-fallback' };
      }
      this.warn(`feed Kraken gagal (${err.message}) dan fallback state tidak lengkap`);
      return { held: false, prices: null, source: 'none' };
    }
  }

  async #loadEquity(state) {
    try {
      const account = await this.client.getAccount();
      if (Number.isFinite(account.equity) && account.equity > 0) return account.equity;
      this.warn('account venue tanpa equity valid; memakai equity simulasi config');
    } catch (err) {
      if (this.config.live) throw err;
      this.warn(`gagal membaca account (${err.message}); dry-run memakai equity simulasi`);
    }
    return this.config.simEquityUsd;
  }

  // Holdings live diambil dari venue (kebenaran di sana). Dry-run
  // memakai holdings state, kecuali ledger simulasi proses ini punya
  // posisi yang lebih baru.
  async #syncHoldings(state) {
    try {
      const positions = await this.client.getPositions();
      if (this.config.live || positions.length > 0) {
        const next = {};
        for (const position of positions) {
          if (this.config.symbols.includes(position.symbol)) {
            next[position.symbol] = position.qty;
          }
        }
        if (this.config.live) state.holdings = next;
        else {
          for (const [symbol, qty] of Object.entries(next)) {
            if (!(symbol in state.holdings)) state.holdings[symbol] = qty;
          }
        }
      }
    } catch (err) {
      if (this.config.live) throw err;
      this.warn(`gagal membaca positions (${err.message}); memakai holdings state`);
    }
  }

  #planIntents({ state, equity, positionValues, prices, exposure, mode, split, dayKey }) {
    if (mode === 'flatten' || state.halted) {
      if (!state.halted) {
        state.halted = true;
        state.haltReason = 'drawdown flatten';
        this.warn('drawdown melewati ambang flatten; menjual semua posisi dan halt');
      }
      return planFlatten({ holdings: state.holdings, prices });
    }

    const turnoverUsed = turnoverOn(state, dayKey);
    const dayBudget = Math.max(0, equity * this.config.maxTurnoverPerDay - turnoverUsed);
    const fillsThisSplit = state.fillsBySplit[split.key] ?? 0;
    // Reservasi pace di dalam cap turnover tick/hari sebelum rebalance
    // menghabiskan budget: pace gerbang fills tidak boleh kelaparan,
    // tapi juga tidak boleh menembus cap. Rebalance memakai sisanya.
    const paceReserveCount = paceOrdersNeeded({
      fillsThisSplit,
      minutesRemaining: split.minutesRemaining,
      targetFillsPerSplit: this.config.targetFillsPerSplit,
    });
    const tickBudget = equity * this.config.maxTurnoverPerTick;
    const paceReserve = Math.min(
      paceReserveCount * paceNotional(equity, this.config),
      dayBudget,
      tickBudget,
    );
    const intents = planRebalance({
      equity,
      positionValues,
      prices,
      exposure,
      config: this.config,
      turnoverBudgetUsd: Math.max(0, Math.min(dayBudget, tickBudget) - paceReserve),
    });
    // Order rebalance yang akan terkirim ikut menghitung pace split ini,
    // supaya pace tidak menumpuk order di atas rebalance yang sudah cukup.
    let paceCount = paceOrdersNeeded({
      fillsThisSplit: fillsThisSplit + intents.length,
      minutesRemaining: split.minutesRemaining,
      targetFillsPerSplit: this.config.targetFillsPerSplit,
    });
    if (paceCount > 0) {
      // Pace tidak boleh menembus cap turnover tick/hari yang sudah
      // dipakai rebalance tick ini. Cap adalah pagar keras; defisit
      // fills dikejar tick berikut, bukan dengan melanggar cap.
      const rebalanceTotal = intents.reduce((sum, i) => sum + (i.notionalUsd ?? 0), 0);
      const remaining = Math.min(
        dayBudget - rebalanceTotal,
        equity * this.config.maxTurnoverPerTick - rebalanceTotal,
      );
      const perOrder = paceNotional(equity, this.config);
      const affordable = perOrder > 0 ? Math.floor(Math.max(0, remaining) / perOrder) : 0;
      if (affordable < paceCount) {
        this.log(`pace dipotong cap turnover: ${paceCount} -> ${affordable} order`);
        paceCount = affordable;
      }
    }
    if (paceCount > 0) {
      const pace = planPaceOrders({
        count: paceCount,
        equity,
        config: this.config,
        cursor: state.paceCursor,
      });
      state.paceCursor += paceCount;
      this.log(
        `pace: fills split ${fillsThisSplit}/${this.config.targetFillsPerSplit}, `
        + `sisa ${split.minutesRemaining} mnt, menambah ${paceCount} order pace`,
      );
      intents.push(...pace);
    }

    if (state.consecutiveRejects >= this.config.rejectBreakerThreshold) {
      const flattenOnly = intents.filter((intent) => intent.reason === 'flatten');
      this.warn(
        `circuit breaker: ${state.consecutiveRejects} reject beruntun; `
        + 'order normal berhenti, hanya flatten keselamatan yang jalan',
      );
      return flattenOnly;
    }
    return intents;
  }

  // Eksekusi intent satu per satu. Urutan per order tidak bisa ditawar:
  // alokasi n -> journal pending -> simpan state -> kirim -> catat ack.
  // Crash di titik mana pun sesudah journal meninggalkan bukti yang
  // direkonsiliasi tick berikut, bukan order yatim tanpa catatan.
  async #executeIntents(state, intents, prices, nowMs, split) {
    let placed = 0;
    let fills = 0;
    let stopped = false;
    const dayKey = wibDayKey(nowMs);

    for (const intent of intents) {
      const n = allocateOrderNumber(state);
      const clientOrderId = makeClientTag(this.config.commit8, n);
      const orderInput = {
        symbol: intent.symbol,
        side: intent.side,
        type: 'market',
        clientOrderId,
      };
      if (intent.side === 'sell' && Number.isFinite(intent.qty) && intent.qty > 0) {
        orderInput.qty = intent.qty;
      } else {
        orderInput.notional = intent.notionalUsd;
      }
      const notionalUsd = Number.isFinite(intent.notionalUsd)
        ? intent.notionalUsd
        : (intent.qty ?? 0) * (prices[intent.symbol] ?? 0);

      journalPending(state, {
        clientOrderId,
        symbol: intent.symbol,
        side: intent.side,
        reason: intent.reason,
        notionalUsd,
        journaledAt: new Date(nowMs).toISOString(),
        payload: { ...orderInput },
      });
      await saveState(this.config.statePath, state, nowMs);

      let ack;
      try {
        ack = await this.client.placeOrder(orderInput);
      } catch (err) {
        if (isDefinitiveReject(err)) {
          removePending(state, clientOrderId);
          recordReject(state);
          pushHistory(state, {
            event: 'rejected', clientOrderId, symbol: intent.symbol,
            status: err instanceof HttpError ? err.status : null,
          }, nowMs);
          this.warn(`order ${clientOrderId} ditolak definitif: ${err.message}`);
          await saveState(this.config.statePath, state, nowMs);
          continue;
        }
        // Ambigu (timeout/5xx/429/helper): venue mungkin sudah menerima.
        // Pending dipertahankan, tick berhenti mengirim order lain.
        this.warn(
          `order ${clientOrderId} ambigu (${err.message}); pending dipertahankan, `
          + 'tidak dikirim ulang, tick berhenti',
        );
        pushHistory(state, { event: 'ambiguous', clientOrderId, symbol: intent.symbol }, nowMs);
        stopped = true;
        break;
      }

      placed += 1;
      addTurnover(state, dayKey, notionalUsd);
      if (FILLED_STATUSES.has(ack.status)) {
        removePending(state, clientOrderId);
        recordFill(state, split.key);
        fills += 1;
        this.#applyFillToHoldings(state, intent, prices);
        this.log(
          `order ${clientOrderId} ${intent.side} ${intent.symbol} `
          + `$${notionalUsd.toFixed(2)} (${intent.reason}) -> ${ack.status}`
          + `${ack.simulated ? ' [simulasi]' : ''}`,
        );
      } else if (DEAD_STATUSES.has(ack.status)) {
        removePending(state, clientOrderId);
        recordReject(state);
        this.warn(`order ${clientOrderId} berstatus ${ack.status}`);
      } else {
        // Ack diterima tapi belum fill (open/accepted; venue live memang
        // ack accepted lalu fill detik kemudian). Journal JANGAN
        // dibersihkan: tick berikut merekonsiliasi pending ini ke orders
        // venue dan mencatat fill/dead-nya. Menghapusnya di sini membuat
        // fillsBySplit/totalFills tidak pernah mencatat fill live dan
        // pace mengejar defisit palsu. Fill tetap tidak dikarang.
        this.log(`order ${clientOrderId} diterima venue berstatus ${ack.status}; journal dipertahankan sampai fill terkonfirmasi`);
      }
      pushHistory(state, {
        event: 'order', clientOrderId, symbol: intent.symbol, side: intent.side,
        reason: intent.reason, notionalUsd, status: ack.status,
        simulated: Boolean(ack.simulated),
      }, nowMs);
      await saveState(this.config.statePath, state, nowMs);
    }
    return { placed, fills, stopped };
  }

  #applyFillToHoldings(state, intent, prices) {
    const price = prices[intent.symbol];
    const current = state.holdings[intent.symbol] ?? 0;
    if (intent.side === 'buy') {
      if (Number.isFinite(price) && price > 0) {
        state.holdings[intent.symbol] = current + intent.notionalUsd / price;
      }
    } else {
      const soldQty = Number.isFinite(intent.qty) && intent.qty > 0
        ? intent.qty
        : (Number.isFinite(price) && price > 0 ? intent.notionalUsd / price : 0);
      const remaining = current - soldQty;
      if (remaining <= 1e-12) delete state.holdings[intent.symbol];
      else state.holdings[intent.symbol] = remaining;
    }
  }
}

// ------------------------------------------------------------ simulasi
// Fast-forward dry-run 24 jam dengan harga sintetis deterministik
// (random walk ber-seed tetap): membuktikan pace fills dan turnover
// tanpa jaringan. State simulasi terpisah dari state race asli.
export async function simulate({ config, logger = console, ticks = 96 } = {}) {
  const simConfig = {
    ...config,
    live: false,
    statePath: `${config.statePath}.sim.json`,
    killPath: `${config.killPath}.sim-none`,
    lockPath: `${config.lockPath}.sim`,
  };
  let seed = 42;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const basePrices = { 'BTC-USD': 90_000, 'ETH-USD': 3_000, 'SOL-USD': 180 };
  const resultKeys = { 'BTC-USD': 'XXBTZUSD', 'ETH-USD': 'XETHZUSD', 'SOL-USD': 'SOLUSD' };
  const fetchImpl = async () => {
    const result = {};
    for (const [symbol, base] of Object.entries(basePrices)) {
      basePrices[symbol] = base * (1 + (random() - 0.5) * 0.004);
      const mid = basePrices[symbol];
      result[resultKeys[symbol]] = {
        a: [String(mid * 1.0005)], b: [String(mid * 0.9995)], c: [String(mid)],
      };
    }
    return { ok: true, status: 200, json: async () => ({ error: [], result }) };
  };
  // Mulai 19:00 WIB = 12:00 UTC, tick tiap 15 menit selama 24 jam.
  let nowMs = Date.UTC(2026, 11, 22, 12, 0, 0);
  const bot = new Bot({
    config: simConfig,
    client: new PredictedClient({ live: false, simEquity: config.simEquityUsd }),
    fetchImpl,
    nowFn: () => nowMs,
    logger: { log: () => {}, warn: (line) => logger.warn?.(line) },
  });
  let placed = 0;
  let fills = 0;
  let lastState = null;
  for (let i = 0; i < ticks; i += 1) {
    const summary = await bot.tick();
    placed += summary.ordersPlaced;
    fills += summary.fills;
    lastState = summary.state ?? lastState;
    nowMs += 15 * 60_000;
  }
  const report = {
    ticks,
    ordersPlaced: placed,
    fills,
    fillsBySplit: lastState?.fillsBySplit ?? {},
    turnoverByDay: lastState?.turnoverByDay ?? {},
    holdings: lastState?.holdings ?? {},
  };
  logger.log?.(`[simulate] ${JSON.stringify(report, null, 2)}`);
  return report;
}

// ------------------------------------------------------------------ CLI

export function parseBotArgs(argv) {
  const args = { once: false, dryRun: false, simulate: false };
  for (const flag of argv) {
    switch (flag) {
      case '--once': args.once = true; break;
      case '--dry-run': args.dryRun = true; break;
      case '--simulate': args.simulate = true; break;
      case '--help':
      case '-h': args.help = true; break;
      default: throw new Error(`argumen tidak dikenal: ${flag}`);
    }
  }
  return args;
}

const USAGE = `Pemakaian:
  node src/bot.mjs --once [--dry-run]   satu tick (cron)
  node src/bot.mjs --simulate           fast-forward dry-run 24 jam
  node src/bot.mjs                      loop tick tiap 15 menit
Live hanya bila PREDICTED_LIVE=1; --dry-run memaksa simulasi.`;

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseBotArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const config = loadConfig(env, args.dryRun ? { live: false } : {});
  console.log(`[bot] ${describeConfig(config)}`);
  if (args.simulate) {
    await simulate({ config });
    return 0;
  }
  const bot = new Bot({ config });
  if (args.once) {
    const summary = await bot.tick();
    console.log(
      `[bot] tick selesai: action=${summary.action} orders=${summary.ordersPlaced} fills=${summary.fills}`,
    );
    return 0;
  }
  let stopping = false;
  process.on('SIGINT', () => { stopping = true; });
  process.on('SIGTERM', () => { stopping = true; });
  while (!stopping) {
    const summary = await bot.tick();
    console.log(
      `[bot] tick selesai: action=${summary.action} orders=${summary.ordersPlaced} fills=${summary.fills}`,
    );
    if (stopping) break;
    await new Promise((resolveSleep) => { setTimeout(resolveSleep, 15 * 60_000); });
  }
  console.log('[bot] berhenti atas sinyal');
  return 0;
}

const isMain = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    if (err instanceof CorruptStateError || err instanceof StateError) {
      console.error(`[bot] FATAL state: ${err.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(`[bot] GAGAL: ${err.message}`);
    process.exitCode = 1;
  });
}
