// Strategi murni (pure functions, tanpa I/O) — gampang dites.
//
// Tesis: rank MPPM gamma=10 menghukum varians. Bot agresif yang
// turnover-nya besar kalah dari bot steady exposure kecil.
// Jadi: long-only, equal-weight, vol-target, rebalance jarang,
// deadband supaya tidak overtrade, cap di mana-mana.
// Edge BELUM terbukti — ini desain bertahan (MPPM>0, fills cukup),
// bukan janji menang.
//
// Pace fills (QC-04/05/14/15/18): targetnya defisit TOTAL aman
// (maks(12, 2x target/split)), bukan memaksa tiap split ke target bila
// total sudah aman. Split1 mengejar separuh target aman; split2 menutup
// seluruh sisa defisit total (kompensasi feed mati / mulai terlambat /
// halt dini). Pace boleh multi-order per slot saat tertinggal jauh,
// mati bila total sudah aman, dan order pace ukuran-min dikecualikan
// dari cap turnover race agar gate min-fills tidak terblokir cap.

export function splitOf(nowMs, race) {
  if (nowMs < race.startMs) return 0; // belum mulai
  if (nowMs < race.splitMs) return 1;
  if (nowMs < race.endMs) return 2;
  return 3; // selesai
}

export function splitElapsedFrac(nowMs, race) {
  const split = splitOf(nowMs, race);
  if (split === 1) return (nowMs - race.startMs) / (race.splitMs - race.startMs);
  if (split === 2) return (nowMs - race.splitMs) / (race.endMs - race.splitMs);
  return split === 0 ? 0 : 1;
}

export function slotIdOf(nowMs, race, rebalanceMinutes) {
  return Math.floor((nowMs - race.startMs) / (rebalanceMinutes * 60_000));
}

/** Volatilitas harian terealisasi dari deret harga (log-return). null bila data kurang. */
export function realizedVolDaily(prices, intervalMinutes) {
  if (!Array.isArray(prices) || prices.length < 4) return null;
  const rets = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i] > 0 && prices[i - 1] > 0) rets.push(Math.log(prices[i] / prices[i - 1]));
  }
  if (rets.length < 3) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  const periodsPerDay = 1440 / intervalMinutes;
  return Math.sqrt(variance * periodsPerDay);
}

/**
 * Vol harian dari sampel harga bertimestamp {t, price} yang terkumpul di
 * state (cron 15 mnt, sampel >=10 mnt). Return diskalakan per akar waktu:
 * r_i / sqrt(dt_hari) -> varians harian. null bila sampel/span kurang.
 */
export function realizedVolDailyFromSamples(samples) {
  if (!Array.isArray(samples)) return null;
  const pts = samples.filter((s) => s && s.t > 0 && s.price > 0)
    .sort((a, b) => a.t - b.t);
  if (pts.length < 4) return null;
  const scaled = [];
  for (let i = 1; i < pts.length; i++) {
    const dtDays = (pts[i].t - pts[i - 1].t) / 86_400_000;
    if (dtDays <= 0 || dtDays > 0.25) continue; // celah >6 jam tidak dipakai
    scaled.push(Math.log(pts[i].price / pts[i - 1].price) / Math.sqrt(dtDays));
  }
  if (scaled.length < 3) return null;
  const mean = scaled.reduce((a, b) => a + b, 0) / scaled.length;
  const variance = scaled.reduce((a, b) => a + (b - mean) ** 2, 0) / (scaled.length - 1);
  const vol = Math.sqrt(variance);
  return Number.isFinite(vol) && vol > 0 ? vol : null;
}

/**
 * Exposure gross dari vol: exposure = targetVol / volAset, di-clamp.
 * Aset makin liar -> posisi makin kecil. Tanpa data vol -> default kecil.
 */
export function exposureForVol(volDaily, cfg) {
  if (!volDaily || !Number.isFinite(volDaily) || volDaily <= 0) return cfg.defaultExposure;
  const raw = cfg.targetVolDaily / volDaily;
  return Math.min(cfg.maxGrossExposure, Math.max(cfg.minGrossExposure, raw));
}

export function drawdownAction(equity, peakEquity, cfg) {
  if (!peakEquity || peakEquity <= 0) return 'none';
  const dd = (peakEquity - equity) / peakEquity;
  if (dd >= cfg.drawdownStop) return 'stop';
  if (dd >= cfg.drawdownReduce) return 'reduce';
  return 'none';
}

/** Total fills aman: buffer di atas gate 10. */
export function safeFillsTotal(cfg) {
  return Math.max(12, cfg.targetFillsPerSplit * 2);
}

/** Fills yang seharusnya sudah terkumpul di titik ini dalam split. */
export function requiredFillsByNow(elapsedFrac, targetFillsPerSplit) {
  // Grace di awal split: entry awal biasanya menghasilkan beberapa fills,
  // tapi jangan memaksa trade di menit pertama hanya demi pace.
  if (elapsedFrac < 0.05) return 0;
  return Math.min(targetFillsPerSplit, Math.ceil(targetFillsPerSplit * elapsedFrac));
}

/**
 * Berapa order pace dibutuhkan slot ini agar defisit fills tertutup
 * sebelum split/race berakhir. Split1: kejar separuh target aman.
 * Split2: kejar SELURUH defisit total aman (kompensasi split1).
 * Total sudah aman -> 0 (QC-15, tidak overtrade slot terakhir).
 */
export function paceOrdersNeeded(input) {
  const { cfg } = input;
  const safe = safeFillsTotal(cfg);
  const totalFills = input.totalFills ?? input.fillsInSplit ?? 0;
  const fillsInSplit = input.fillsInSplit ?? totalFills;
  const slotsPerSplit = Math.max(1, Math.round(720 / cfg.rebalanceMinutes));
  const split = input.split ??
    ((input.slotId ?? 0) >= slotsPerSplit ? 2 : 1);
  // Lantai sebaran 5 fills/split: total aman tapi split ini <5 tetap
  // pace kecil (robust bila sebagian fill tak terhitung venue). Di atas
  // lantai + total aman = mati (QC-15).
  const otherSplitFills = Math.max(0, totalFills - fillsInSplit);
  const goalEndOfSplit = split === 1
    ? Math.ceil(safe / 2)
    : Math.max(safe, otherSplitFills + 5);
  const deficit = Math.max(0, goalEndOfSplit - totalFills);
  if (deficit === 0) return 0;
  let slotsRemaining = input.slotsRemainingInSplit;
  if (!Number.isInteger(slotsRemaining) || slotsRemaining < 1) {
    const elapsed = Math.min(1, Math.max(0, input.elapsedFrac ?? 0));
    slotsRemaining = Math.max(1, Math.ceil((1 - elapsed) * slotsPerSplit));
    if (Number.isInteger(input.slotId)) {
      slotsRemaining = Math.max(1, slotsPerSplit - (input.slotId % slotsPerSplit));
    }
  }
  // Sebar defisit ke slot tersisa; tertinggal jauh / slot sedikit =
  // multi-order per slot (cap 6 order kecil, QC-04/14).
  return Math.min(6, Math.ceil(deficit / slotsRemaining));
}

/**
 * Rencanakan order satu rebalance.
 *
 * input: {
 *   equity, prices {SYM: harga}, positions {SYM: qty},
 *   exposure (fraksi gross target), action: 'none'|'reduce'|'stop'|'pace-only',
 *   fillsInSplit, totalFills, split, elapsedFrac,
 *   slotsRemainingInSplit, turnoverUsedFrac, cfg, slotId,
 *   paceCountOverride (halt pace: jumlah order kecil persis)
 * }
 * output: { orders: [{symbol, side, notionalUsd, quantity, priceRef,
 *           positionQty, flatten, reason}], turnoverFrac, notes: [] }
 *
 * Tag mf1.<commit8>.<n> dialokasikan bot dari state persisten saat order
 * benar-benar dikirim (bukan di fungsi murni ini). Long-only: sell tidak
 * pernah melebihi posisi; flatten=true berarti jual seluruh posisi dan bot
 * wajib memakai qty string persis dari positions venue. Flatten mengabaikan
 * deadband/min-order/cap: semua posisi >0 dijual termasuk debu (QC-02).
 */
export function planOrders(input) {
  const { equity, prices, positions, cfg } = input;
  const notes = [];
  if (!equity || equity <= 0) return { orders: [], turnoverFrac: 0, notes: ['equity tidak valid'] };

  const flattening = input.action === 'stop';
  const paceOnly = input.action === 'pace-only';
  let exposure = input.exposure;
  if (input.action === 'reduce') { exposure *= 0.5; notes.push('drawdown reduce: exposure x0.5'); }
  if (flattening) { exposure = 0; notes.push('drawdown stop: flatten semua posisi'); }
  if (paceOnly) { exposure = 0; notes.push('halt pace: order sangat kecil demi min fills'); }

  const symbols = cfg.symbols.filter((s) => prices[s] > 0);
  if (symbols.length === 0 && !flattening) {
    return { orders: [], turnoverFrac: 0, notes: ['tidak ada harga valid'] };
  }

  const perSymbolTargetFrac = symbols.length
    ? Math.min(exposure / symbols.length, cfg.perSymbolCap)
    : 0;
  const deadbandUsd = cfg.deadbandFrac * equity;
  const minOrderUsd = cfg.minOrderFrac * equity;

  // Kandidat delta menuju target per simbol. Flatten tetap memuat simbol
  // berposisi walau harga feed hilang (qty exact venue yang dikirim).
  const candidateSymbols = flattening ? cfg.symbols : symbols;
  const candidates = [];
  for (const symbol of candidateSymbols) {
    const price = prices[symbol] || 0;
    const positionQty = positions[symbol] || 0;
    const currentUsd = positionQty * price;
    const targetUsd = perSymbolTargetFrac * equity;
    let deltaUsd = targetUsd - currentUsd;
    // Long-only: tidak short. Sell maksimal sebesar posisi.
    if (deltaUsd < -currentUsd) deltaUsd = -currentUsd;
    candidates.push({ symbol, price, positionQty, currentUsd, targetUsd, deltaUsd });
  }
  // Posisi simbol di luar cfg.symbols: catat keras (exposure gross nyata
  // lebih besar dari plan). Flatten hanya via simbol race whitelist;
  // operator wajib sadar posisi asing ini tidak disentuh bot.
  for (const [symbol, qty] of Object.entries(positions)) {
    if (qty > 0 && !cfg.symbols.includes(symbol)) {
      notes.push(`PERINGATAN posisi asing ${symbol} qty ${qty} di luar cfg.symbols — tidak di-plan/flatten bot`);
    }
  }

  // --- Flatten: semua posisi >0, abaikan deadband/min/cap (QC-02) ---
  if (flattening) {
    const orders = candidates
      .filter((c) => c.positionQty > 0)
      .map((c) => ({
        symbol: c.symbol,
        side: 'sell',
        notionalUsd: c.currentUsd,
        quantity: c.positionQty,
        priceRef: c.price,
        positionQty: c.positionQty,
        flatten: true,
        reason: 'flatten-drawdown-stop',
      }));
    const turnoverFrac = orders.reduce((a, o) => a + o.notionalUsd, 0) / equity;
    return { orders, turnoverFrac, notes };
  }

  // --- Order alami menuju target (bukan pace-only) ---
  const chosen = paceOnly
    ? []
    : candidates.filter((c) => Math.abs(c.deltaUsd) >= Math.max(deadbandUsd, minOrderUsd));

  const orders = [];
  const plannedDelta = {}; // symbol -> delta USD terencana slot ini
  const addOrder = (c, deltaUsd, reason) => {
    // R6 (QC-ULANG): order alami/pace non-flatten di-clamp ke cap absolut
    // satu order, bukan melempar di buildOrderPayload tiap tick selamanya
    // bila operator set cap kecil yang sah (mis. $1.000 < order alami
    // ~$2.667). Flatten tidak lewat sini (jalur stop di atas, qty exact).
    const capUsd = cfg.maxOrderNotionalUsd ?? 25_000;
    if (Math.abs(deltaUsd) > capUsd) {
      notes.push(
        `${c.symbol}: order $${Math.abs(deltaUsd).toFixed(2)} di-clamp ke cap ` +
        `PREDICTED_MAX_ORDER_NOTIONAL_USD $${capUsd}`,
      );
      deltaUsd = Math.sign(deltaUsd) * capUsd;
    }
    const notionalUsd = Math.abs(deltaUsd);
    if (!(notionalUsd > 0)) return false;
    const side = deltaUsd > 0 ? 'buy' : 'sell';
    const positionQty = c.positionQty;
    orders.push({
      symbol: c.symbol,
      side,
      notionalUsd,
      quantity: side === 'sell' && notionalUsd >= c.currentUsd * 0.999 && c.currentUsd > 0
        ? positionQty
        : notionalUsd / c.price,
      priceRef: c.price,
      positionQty,
      // Sell sebesar (hampir) seluruh posisi = close: bot pakai qty persis
      // positions, bukan hasil bagi notional/harga (cash_only + sisa debu).
      flatten: side === 'sell' && positionQty > 0 &&
        notionalUsd >= positionQty * c.price * 0.999,
      reason,
    });
    plannedDelta[c.symbol] = (plannedDelta[c.symbol] || 0) + deltaUsd;
    return true;
  };

  if (chosen.length > 0) {
    // Cap turnover order alami: per-rebalance dan sisa cap race.
    const remainingRaceFrac = Math.max(0, cfg.turnoverCapRace - (input.turnoverUsedFrac || 0));
    const capFrac = Math.min(cfg.turnoverCapPerRebalance, remainingRaceFrac);
    const capUsd = capFrac * equity;
    const totalAbs = chosen.reduce((a, c) => a + Math.abs(c.deltaUsd), 0);
    const scale = totalAbs > capUsd && totalAbs > 0 ? capUsd / totalAbs : 1;
    if (scale < 1) {
      notes.push(`turnover alami di-scale ${scale.toFixed(3)} agar <= cap ${(capFrac * 100).toFixed(1)}% equity`);
    }
    for (const c of chosen) {
      const deltaUsd = c.deltaUsd * scale;
      if (Math.abs(deltaUsd) < minOrderUsd) {
        notes.push(`${c.symbol}: order alami $${Math.abs(deltaUsd).toFixed(2)} di bawah min, dilewati`);
        continue;
      }
      addOrder(c, deltaUsd, 'rebalance');
    }
  }

  // --- Pace fills: tutup kekurangan jumlah order slot ini ---
  const paceNeeded = paceOnly
    ? Math.max(0, Math.min(6, input.paceCountOverride ?? 0))
    : paceOrdersNeeded(input);
  let paceToAdd = Math.max(0, paceNeeded - orders.length);
  // Pengecualian cap turnover race hanya untuk pace MENDESAK (defisit
  // fills melebihi sisa slot, paceNeeded>1) atau halt pace. Pace rutin
  // awal race tetap tunduk cap: cap habis = tidak ada order (QC-18 vs
  // cap biasa). Saat mendesak tiba, multi-order pace menutup defisit.
  const remainingRaceUsd = Math.max(0, cfg.turnoverCapRace - (input.turnoverUsedFrac || 0)) * equity;
  if (paceToAdd > 0 && !paceOnly && paceNeeded <= 1 && remainingRaceUsd < minOrderUsd) {
    notes.push('pace rutin ditahan cap turnover race (belum mendesak)');
    paceToAdd = 0;
  }
  if (paceToAdd > 0 && candidates.length > 0) {
    const capUsd = cfg.perSymbolCap * equity;
    // Urut: delta terbesar dulu (menuju target); pace-only: posisi terbesar
    // dulu untuk sell pengurang exposure, lalu buy terkecil.
    const sorted = [...candidates].sort((a, b) => paceOnly
      ? b.currentUsd - a.currentUsd
      : Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd));
    let idx = 0;
    let guard = 0;
    while (paceToAdd > 0 && guard < 24) {
      guard += 1;
      const c = sorted[idx % sorted.length];
      idx += 1;
      const planned = plannedDelta[c.symbol] || 0;
      const projectedUsd = c.currentUsd + planned;
      let deltaUsd = 0;
      if (paceOnly) {
        // Exposure nyaris nol: jual posisi pace sebelumnya bila ada,
        // selain itu buy minOrder satu simbol bergiliran.
        if (projectedUsd >= minOrderUsd) deltaUsd = -Math.min(minOrderUsd, projectedUsd);
        else if (projectedUsd > 0 && projectedUsd < minOrderUsd && planned === 0) {
          deltaUsd = -projectedUsd; // bersihkan debu sekalian jadi fill
        } else if (projectedUsd + minOrderUsd <= capUsd) deltaUsd = minOrderUsd;
      } else {
        const remainingDelta = c.deltaUsd - planned;
        if (Math.abs(remainingDelta) >= minOrderUsd) {
          deltaUsd = Math.sign(remainingDelta) *
            Math.min(Math.abs(remainingDelta), minOrderUsd * 2);
          if (Math.abs(deltaUsd) < minOrderUsd) deltaUsd = Math.sign(deltaUsd) * minOrderUsd;
        } else if (projectedUsd + minOrderUsd <= capUsd) {
          deltaUsd = minOrderUsd; // nudge buy di bawah cap
        } else if (projectedUsd >= minOrderUsd) {
          deltaUsd = -Math.min(minOrderUsd, projectedUsd); // nudge sell
        } else if (projectedUsd > 0) {
          deltaUsd = -projectedUsd;
        }
      }
      // Sell tidak pernah melebihi posisi terproyeksi.
      if (deltaUsd < -projectedUsd) deltaUsd = -projectedUsd;
      if (deltaUsd !== 0 && addOrder(c, deltaUsd, paceOnly ? 'halt-pace-fills' : 'pace-fills')) {
        paceToAdd -= 1;
      }
    }
    if (paceToAdd < paceNeeded) {
      notes.push(
        `pace fills: ${paceNeeded - paceToAdd} order kecil dipaksa ` +
        `(total fills ${input.totalFills ?? input.fillsInSplit ?? 0}, target aman ${safeFillsTotal(cfg)})` +
        ((input.turnoverUsedFrac || 0) >= cfg.turnoverCapRace - 0.01
          ? '; pace dikecualikan dari cap turnover race demi min fills'
          : ''),
      );
    }
  }

  if (orders.length === 0) {
    notes.push(paceOnly ? 'halt pace tidak dibutuhkan slot ini' : 'di dalam deadband, tidak trade');
  }
  const turnoverFrac = orders.reduce((a, o) => a + o.notionalUsd, 0) / equity;
  return { orders, turnoverFrac, notes };
}
