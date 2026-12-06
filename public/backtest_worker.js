// Web Worker for TXF/MXF/TMF Moving-Average + Candlestick Strategy Backtesting
// Decodes bars in Asia/Taipei (+08:00) identically to public/index.html

const TW_OFFSET_MS = 8 * 60 * 60 * 1000;
const CONTRACT_META = {
  TXF: { name: 'TXF 大台', mult: 200, feePts: 1.5, dailyUrl: '/data/txf_1d.json' },
  MXF: { name: 'MXF 小台', mult: 50, feePts: 2.0, dailyUrl: '/data/mxf_1d.json' },
  TMF: { name: 'TMF 微台', mult: 10, feePts: 3.0, dailyUrl: '/data/tmf_1d.json' },
};

let manifestCache = null;
const yearRawCache = new Map();
const dailyCache = new Map();

function getTaiwanParts(tsMs) {
  const d = new Date(tsMs + TW_OFFSET_MS);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    dow: d.getUTCDay(),
    h: d.getUTCHours(),
    min: d.getUTCMinutes(),
  };
}

function formatDateTW(tsMs) {
  const p = getTaiwanParts(tsMs);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function formatTimeTW(tsMs) {
  const p = getTaiwanParts(tsMs);
  return `${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}`;
}

function isDaySessionHourMin(h, m) {
  const mins = h * 60 + m;
  return mins >= 8 * 60 + 45 && mins <= 13 * 60 + 45;
}

function rawRowToBar5m(r) {
  const ts = r[0] * 60000;
  const p = getTaiwanParts(ts);
  const isDay = isDaySessionHourMin(p.h, p.min);
  return {
    ts,
    dateStr: `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`,
    timeStr: `${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}`,
    h: p.h,
    min: p.min,
    session: isDay ? 'day' : 'night',
    open: r[1],
    high: r[2],
    low: r[3],
    close: r[4],
    volume: r[5] || 0,
  };
}

function aggregate5mBars(bars5m, tf, sessionFilter) {
  const filtered = sessionFilter === 'all'
    ? bars5m
    : bars5m.filter(b => b.session === sessionFilter);

  if (tf === '5m') return filtered;

  const tfMinutes = tf === '15m' ? 15 : tf === '30m' ? 30 : tf === '60m' ? 60 : 1440;
  const map = new Map();

  for (let i = 0; i < filtered.length; i++) {
    const b = filtered[i];
    let bucketTs;
    let dateStr = b.dateStr;
    let timeStr = b.timeStr;
    if (tf === '1d') {
      const p = getTaiwanParts(b.ts);
      bucketTs = Date.UTC(p.y, p.m - 1, p.day) - TW_OFFSET_MS;
      dateStr = formatDateTW(bucketTs);
      timeStr = '08:45';
    } else {
      const intervalMs = tfMinutes * 60000;
      bucketTs = Math.floor(b.ts / intervalMs) * intervalMs;
      dateStr = formatDateTW(bucketTs);
      timeStr = formatTimeTW(bucketTs);
    }

    let cur = map.get(bucketTs);
    if (!cur) {
      const p = getTaiwanParts(bucketTs);
      cur = {
        ts: bucketTs,
        dateStr,
        timeStr,
        h: p.h,
        min: p.min,
        session: tf === '1d' ? 'day' : (isDaySessionHourMin(p.h, p.min) ? 'day' : 'night'),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      };
      map.set(bucketTs, cur);
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }
  return Array.from(map.values()).sort((a, b) => a.ts - b.ts);
}

async function ensureManifest() {
  if (manifestCache) return manifestCache;
  const res = await fetch('/data/txf_5m/manifest.json', { cache: 'default' });
  if (!res.ok) throw new Error('無法載入 /data/txf_5m/manifest.json');
  manifestCache = await res.json();
  return manifestCache;
}

async function loadBarsForBacktest(symbol, tf, startYear, endYear, sessionFilter) {
  if (tf === '1d' && sessionFilter === 'day') {
    const meta = CONTRACT_META[symbol] || CONTRACT_META.TXF;
    if (!dailyCache.has(symbol)) {
      const res = await fetch(meta.dailyUrl, { cache: 'default' });
      if (!res.ok) throw new Error(`無法載入 ${meta.dailyUrl}`);
      const payload = await res.json();
      const rows = (payload.daily || []).map(r => {
        const parts = String(r.d).split('-').map(Number);
        const ts = Date.UTC(parts[0], parts[1] - 1, parts[2]) - TW_OFFSET_MS;
        return {
          ts,
          dateStr: String(r.d),
          timeStr: '08:45',
          h: 8,
          min: 45,
          session: 'day',
          open: Math.round(r.o),
          high: Math.round(r.h),
          low: Math.round(r.l),
          close: Math.round(r.c),
          volume: Math.round(r.v || 0),
        };
      });
      dailyCache.set(symbol, rows);
    }
    const allDaily = dailyCache.get(symbol);
    return allDaily.filter(b => {
      const yr = Number(b.dateStr.slice(0, 4));
      return yr >= startYear && yr <= endYear;
    });
  }

  const manifest = await ensureManifest();
  const available = (manifest.years || []).filter(y => y.year >= startYear && y.year <= endYear);
  available.sort((a, b) => a.year - b.year);

  const missing = available.filter(y => !yearRawCache.has(y.year));
  if (missing.length) {
    self.postMessage({ type: 'progress', message: `正在載入 ${missing.map(m => m.year).join(', ')} 年 5分K歷史資料…` });
    const CONCURRENCY = 4;
    for (let i = 0; i < missing.length; i += CONCURRENCY) {
      const chunk = missing.slice(i, i + CONCURRENCY);
      const loaded = await Promise.all(chunk.map(async item => {
        const res = await fetch(item.url, { cache: 'default' });
        if (!res.ok) return { year: item.year, bars: [] };
        const json = await res.json();
        return { year: item.year, bars: Array.isArray(json.bars) ? json.bars : [] };
      }));
      loaded.forEach(item => {
        yearRawCache.set(item.year, item.bars.map(rawRowToBar5m));
      });
    }
  }

  const combined5m = [];
  for (const item of available) {
    const arr = yearRawCache.get(item.year);
    if (arr && arr.length) combined5m.push(...arr);
  }
  return aggregate5mBars(combined5m, tf, sessionFilter);
}

function computeMA(bars, period, type) {
  const n = bars.length;
  const out = new Float64Array(n);
  out.fill(NaN);
  if (period <= 0 || n < period) return out;

  if (type === 'EMA') {
    const k = 2 / (period + 1);
    let sum = 0;
    for (let i = 0; i < period; i++) sum += bars[i].close;
    let ema = sum / period;
    out[period - 1] = ema;
    for (let i = period; i < n; i++) {
      ema = bars[i].close * k + ema * (1 - k);
      out[i] = ema;
    }
    return out;
  }

  // SMA O(N) sliding window
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += bars[i].close;
    if (i >= period) sum -= bars[i - period].close;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function computeAvgVolume(bars, period = 20) {
  const n = bars.length;
  const out = new Float64Array(n);
  out.fill(NaN);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += bars[i].volume || 0;
    if (i >= period) sum -= bars[i - period].volume || 0;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function getSlopeUp(maArr, idx, lookback = 1) {
  if (idx - lookback < 0) return false;
  return Number.isFinite(maArr[idx]) && Number.isFinite(maArr[idx - lookback]) && maArr[idx] > maArr[idx - lookback];
}

function getSlopeDown(maArr, idx, lookback = 1) {
  if (idx - lookback < 0) return false;
  return Number.isFinite(maArr[idx]) && Number.isFinite(maArr[idx - lookback]) && maArr[idx] < maArr[idx - lookback];
}

function checkEntrySignal(bars, i, ma1, ma2, ma3, avgVol, cfg) {
  if (i < 3) return 0;
  const b = bars[i];
  const prev = bars[i - 1];
  const m1 = ma1[i], m2 = ma2[i], m3 = ma3[i];
  const pm1 = ma1[i - 1], pm2 = ma2[i - 1], pm3 = ma3[i - 1];
  if (!Number.isFinite(m1) || !Number.isFinite(m2) || !Number.isFinite(m3)) return 0;
  if (!Number.isFinite(pm1) || !Number.isFinite(pm2) || !Number.isFinite(pm3)) return 0;

  const range = Math.max(1, b.high - b.low);
  const body = Math.abs(b.close - b.open);
  const bodyRatio = (body / range) * 100;
  const upperWickRatio = ((b.high - Math.max(b.open, b.close)) / range) * 100;
  const lowerWickRatio = ((Math.min(b.open, b.close) - b.low) / range) * 100;

  const allowLong = cfg.direction === 'long' || cfg.direction === 'both';
  const allowShort = cfg.direction === 'short' || cfg.direction === 'both';

  // --- Evaluate LONG ---
  if (allowLong) {
    let ok = true;
    const isBullAlign = m1 > m2 && m2 > m3;
    const wasBullAlign = pm1 > pm2 && pm2 > pm3;

    if (cfg.reqTriAlign && !isBullAlign) ok = false;
    if (ok && cfg.reqFreshAlign && !(isBullAlign && !wasBullAlign)) ok = false;
    if (ok && cfg.reqGoldenCross && !(pm1 <= pm2 && m1 > m2)) ok = false;
    if (ok && cfg.reqSlopeAll) {
      const lb = cfg.slopeBars || 1;
      if (!getSlopeUp(ma1, i, lb) || !getSlopeUp(ma2, i, lb) || !getSlopeUp(ma3, i, lb)) ok = false;
    } else if (ok && cfg.reqSlopeSlow) {
      const lb = cfg.slopeBars || 1;
      if (!getSlopeUp(ma2, i, lb) || !getSlopeUp(ma3, i, lb)) ok = false;
    }
    if (ok && cfg.reqMaExpand) {
      if ((m1 - m2) <= (pm1 - pm2)) ok = false;
    }

    // Candle filters (Long)
    if (ok && cfg.reqCloseAboveMa === 'ma1' && !(b.close > m1)) ok = false;
    if (ok && cfg.reqCloseAboveMa === 'all' && !(b.close > m1 && b.close > m2 && b.close > m3)) ok = false;
    if (ok && cfg.reqPrevBreakClose && !(b.close > prev.high)) ok = false;
    if (ok && cfg.reqCandleColor && !(b.close > b.open)) ok = false;
    if (ok && cfg.minBodyRatio > 0 && bodyRatio < cfg.minBodyRatio) ok = false;
    if (ok && cfg.maxOpposingWickRatio < 100 && upperWickRatio > cfg.maxOpposingWickRatio) ok = false;
    if (ok && cfg.minBodyPts > 0 && body < cfg.minBodyPts) ok = false;
    if (ok && cfg.maxRangePts > 0 && range > cfg.maxRangePts) ok = false;
    if (ok && cfg.maxBiasPct > 0) {
      const biasPct = ((b.close - m2) / m2) * 100;
      if (biasPct > cfg.maxBiasPct) ok = false;
    }
    if (ok && cfg.reqPullbackBounce) {
      // Touched near MA1/MA2 (low <= MA1*1.001 or prev.low <= MA1) and closed strong above MA1
      const touched = b.low <= m1 || prev.low <= pm1 || b.low <= m2;
      if (!(touched && b.close > m1 && b.close > b.open)) ok = false;
    }
    if (ok && cfg.reqBreakoutN > 0 && i >= cfg.reqBreakoutN) {
      let maxH = -Infinity;
      for (let j = i - cfg.reqBreakoutN; j < i; j++) {
        if (bars[j].high > maxH) maxH = bars[j].high;
      }
      if (!(b.close > maxH)) ok = false;
    }
    if (ok && cfg.minVolRatio > 0 && Number.isFinite(avgVol[i]) && avgVol[i] > 0) {
      if (b.volume < avgVol[i] * cfg.minVolRatio) ok = false;
    }

    if (ok) return 1;
  }

  // --- Evaluate SHORT ---
  if (allowShort) {
    let ok = true;
    const isBearAlign = m1 < m2 && m2 < m3;
    const wasBearAlign = pm1 < pm2 && pm2 < pm3;

    if (cfg.reqTriAlign && !isBearAlign) ok = false;
    if (ok && cfg.reqFreshAlign && !(isBearAlign && !wasBearAlign)) ok = false;
    if (ok && cfg.reqGoldenCross && !(pm1 >= pm2 && m1 < m2)) ok = false;
    if (ok && cfg.reqSlopeAll) {
      const lb = cfg.slopeBars || 1;
      if (!getSlopeDown(ma1, i, lb) || !getSlopeDown(ma2, i, lb) || !getSlopeDown(ma3, i, lb)) ok = false;
    } else if (ok && cfg.reqSlopeSlow) {
      const lb = cfg.slopeBars || 1;
      if (!getSlopeDown(ma2, i, lb) || !getSlopeDown(ma3, i, lb)) ok = false;
    }
    if (ok && cfg.reqMaExpand) {
      if ((m2 - m1) <= (pm2 - pm1)) ok = false;
    }

    // Candle filters (Short)
    if (ok && cfg.reqCloseAboveMa === 'ma1' && !(b.close < m1)) ok = false;
    if (ok && cfg.reqCloseAboveMa === 'all' && !(b.close < m1 && b.close < m2 && b.close < m3)) ok = false;
    if (ok && cfg.reqPrevBreakClose && !(b.close < prev.low)) ok = false;
    if (ok && cfg.reqCandleColor && !(b.close < b.open)) ok = false;
    if (ok && cfg.minBodyRatio > 0 && bodyRatio < cfg.minBodyRatio) ok = false;
    if (ok && cfg.maxOpposingWickRatio < 100 && lowerWickRatio > cfg.maxOpposingWickRatio) ok = false;
    if (ok && cfg.minBodyPts > 0 && body < cfg.minBodyPts) ok = false;
    if (ok && cfg.maxRangePts > 0 && range > cfg.maxRangePts) ok = false;
    if (ok && cfg.maxBiasPct > 0) {
      const biasPct = ((m2 - b.close) / m2) * 100;
      if (biasPct > cfg.maxBiasPct) ok = false;
    }
    if (ok && cfg.reqPullbackBounce) {
      const touched = b.high >= m1 || prev.high >= pm1 || b.high >= m2;
      if (!(touched && b.close < m1 && b.close < b.open)) ok = false;
    }
    if (ok && cfg.reqBreakoutN > 0 && i >= cfg.reqBreakoutN) {
      let minL = Infinity;
      for (let j = i - cfg.reqBreakoutN; j < i; j++) {
        if (bars[j].low < minL) minL = bars[j].low;
      }
      if (!(b.close < minL)) ok = false;
    }
    if (ok && cfg.minVolRatio > 0 && Number.isFinite(avgVol[i]) && avgVol[i] > 0) {
      if (b.volume < avgVol[i] * cfg.minVolRatio) ok = false;
    }

    if (ok) return -1;
  }

  return 0;
}

function runBacktestOnPrepared(bars, ma1, ma2, ma3, avgVol, cfg, keepDetails = true) {
  const n = bars.length;
  const meta = CONTRACT_META[cfg.symbol] || CONTRACT_META.TXF;
  const pointValue = meta.mult * (cfg.lots || 1);
  const roundTripCostPts = Number(cfg.costPts) || 0;
  const fillMode = cfg.fillMode || 'nextOpen'; // 'nextOpen' avoids lookahead bias; 'close' fills at signal close
  const slPts = Number(cfg.stopLossPts) || 0;
  const tpPts = Number(cfg.takeProfitPts) || 0;
  const trailTrigger = Number(cfg.trailTriggerPts) || 0;
  const trailDist = Number(cfg.trailDistPts) || 0;

  let pos = 0; // 1 = long, -1 = short, 0 = flat
  let entryIdx = -1;
  let entryPrice = 0;
  let bestFavorable = 0;
  let pendingSignal = 0;

  let cumPts = 0;
  let peakPts = 0;
  let maxDdPts = 0;
  let winCount = 0;
  let lossCount = 0;
  let grossProfitPts = 0;
  let grossLossPts = 0;
  let totalHoldBars = 0;
  let maxWinPts = 0;
  let maxLossPts = 0;
  let consecWins = 0;
  let consecLosses = 0;
  let maxConsecWins = 0;
  let maxConsecLosses = 0;

  const trades = [];
  const equityCurve = keepDetails ? [] : null;
  if (keepDetails) equityCurve.push({ idx: 0, ts: bars[0]?.ts || 0, pts: 0, ddPts: 0 });

  function closeTrade(exitIdx, exitPrice, reason) {
    const rawPts = pos === 1 ? (exitPrice - entryPrice) : (entryPrice - exitPrice);
    const netPts = rawPts - roundTripCostPts;
    const netTwd = netPts * pointValue;
    cumPts += netPts;
    if (cumPts > peakPts) peakPts = cumPts;
    const ddPts = peakPts - cumPts;
    if (ddPts > maxDdPts) maxDdPts = ddPts;

    const holdBars = Math.max(1, exitIdx - entryIdx);
    totalHoldBars += holdBars;

    if (netPts > 0) {
      winCount++;
      grossProfitPts += netPts;
      if (netPts > maxWinPts) maxWinPts = netPts;
      consecWins++;
      consecLosses = 0;
      if (consecWins > maxConsecWins) maxConsecWins = consecWins;
    } else {
      lossCount++;
      grossLossPts += Math.abs(netPts);
      if (netPts < maxLossPts) maxLossPts = netPts;
      consecLosses++;
      consecWins = 0;
      if (consecLosses > maxConsecLosses) maxConsecLosses = consecLosses;
    }

    if (keepDetails) {
      trades.push({
        id: trades.length + 1,
        side: pos === 1 ? '多' : '空',
        entryIdx,
        exitIdx,
        entryTime: `${bars[entryIdx].dateStr} ${bars[entryIdx].timeStr}`,
        exitTime: `${bars[exitIdx].dateStr} ${bars[exitIdx].timeStr}`,
        entryPrice: Math.round(entryPrice * 100) / 100,
        exitPrice: Math.round(exitPrice * 100) / 100,
        rawPts: Math.round(rawPts * 100) / 100,
        netPts: Math.round(netPts * 100) / 100,
        netTwd: Math.round(netTwd),
        cumPts: Math.round(cumPts * 100) / 100,
        holdBars,
        reason,
      });
      equityCurve.push({
        idx: exitIdx,
        ts: bars[exitIdx].ts,
        pts: Math.round(cumPts * 100) / 100,
        ddPts: Math.round(ddPts * 100) / 100,
      });
    }
    pos = 0;
    entryIdx = -1;
    entryPrice = 0;
    bestFavorable = 0;
  }

  for (let i = 0; i < n; i++) {
    const b = bars[i];

    // 1. Execute pending nextOpen signal at bar i open
    if (fillMode === 'nextOpen' && pendingSignal !== 0 && pos === 0) {
      pos = pendingSignal;
      entryIdx = i;
      entryPrice = b.open;
      bestFavorable = b.open;
      pendingSignal = 0;
    } else {
      pendingSignal = 0;
    }

    // 2. Manage open position (intrabar stop / take profit / trailing stop, then MA / session exit on close)
    if (pos !== 0) {
      let exited = false;
      if (pos === 1) {
        if (b.high > bestFavorable) bestFavorable = b.high;
        if (slPts > 0 && b.low <= entryPrice - slPts) {
          closeTrade(i, Math.min(b.open, entryPrice - slPts), '停損出場');
          exited = true;
        } else if (tpPts > 0 && b.high >= entryPrice + tpPts) {
          closeTrade(i, Math.max(b.open, entryPrice + tpPts), '停利出場');
          exited = true;
        } else if (trailTrigger > 0 && trailDist > 0 && (bestFavorable - entryPrice) >= trailTrigger) {
          const stopLvl = bestFavorable - trailDist;
          if (b.low <= stopLvl) {
            closeTrade(i, Math.min(b.open, stopLvl), '移動停利');
            exited = true;
          }
        }
      } else {
        if (b.low < bestFavorable) bestFavorable = b.low;
        if (slPts > 0 && b.high >= entryPrice + slPts) {
          closeTrade(i, Math.max(b.open, entryPrice + slPts), '停損出場');
          exited = true;
        } else if (tpPts > 0 && b.low <= entryPrice - tpPts) {
          closeTrade(i, Math.min(b.open, entryPrice - tpPts), '停利出場');
          exited = true;
        } else if (trailTrigger > 0 && trailDist > 0 && (entryPrice - bestFavorable) >= trailTrigger) {
          const stopLvl = bestFavorable + trailDist;
          if (b.high >= stopLvl) {
            closeTrade(i, Math.max(b.open, stopLvl), '移動停利');
            exited = true;
          }
        }
      }

      // Close-based MA exit or Day-close exit
      if (!exited && i < n - 1) {
        const m1 = ma1[i], m2 = ma2[i], m3 = ma3[i];
        let maExitReason = '';
        if (cfg.dayCloseFlat && cfg.tf !== '1d') {
          const mins = b.h * 60 + b.min;
          if (mins >= 13 * 60 + 35 && mins <= 13 * 60 + 45) {
            maExitReason = '日盤收盤平倉';
          }
        }
        if (!maExitReason && Number.isFinite(m1) && Number.isFinite(m2) && Number.isFinite(m3)) {
          if (pos === 1) {
            if (cfg.exitMode === 'closeBelowMa1' && b.close < m1) maExitReason = `收盤跌破 MA${cfg.ma1}`;
            else if (cfg.exitMode === 'closeBelowMa2' && b.close < m2) maExitReason = `收盤跌破 MA${cfg.ma2}`;
            else if (cfg.exitMode === 'breakTriAlign' && !(m1 > m2 && m2 > m3)) maExitReason = '三線多排破壞';
            else if (cfg.exitMode === 'deathCross' && m1 < m2) maExitReason = `MA${cfg.ma1} 死叉 MA${cfg.ma2}`;
          } else {
            if (cfg.exitMode === 'closeBelowMa1' && b.close > m1) maExitReason = `收盤站上 MA${cfg.ma1}`;
            else if (cfg.exitMode === 'closeBelowMa2' && b.close > m2) maExitReason = `收盤站上 MA${cfg.ma2}`;
            else if (cfg.exitMode === 'breakTriAlign' && !(m1 < m2 && m2 < m3)) maExitReason = '三線空排破壞';
            else if (cfg.exitMode === 'deathCross' && m1 > m2) maExitReason = `MA${cfg.ma1} 金叉 MA${cfg.ma2}`;
          }
        }

        if (maExitReason) {
          if (fillMode === 'nextOpen') {
            closeTrade(i + 1, bars[i + 1].open, maExitReason);
          } else {
            closeTrade(i, b.close, maExitReason);
          }
        }
      }
    }

    // 3. Evaluate new entry when flat
    if (pos === 0 && i < n - 1) {
      // Prevent entering right on the 13:35-13:45 close bar if dayCloseFlat is active
      if (cfg.dayCloseFlat && cfg.tf !== '1d' && (b.h * 60 + b.min) >= 13 * 60 + 35) continue;
      const sig = checkEntrySignal(bars, i, ma1, ma2, ma3, avgVol, cfg);
      if (sig !== 0) {
        if (fillMode === 'nextOpen') {
          pendingSignal = sig;
        } else {
          pos = sig;
          entryIdx = i;
          entryPrice = b.close;
          bestFavorable = b.close;
        }
      }
    }
  }

  // Close leftover position at final bar
  if (pos !== 0 && n > 0) {
    closeTrade(n - 1, bars[n - 1].close, '期末平倉');
  }

  const totalTrades = winCount + lossCount;
  const winRate = totalTrades ? (winCount / totalTrades) * 100 : 0;
  const profitFactor = grossLossPts > 0 ? grossProfitPts / grossLossPts : (grossProfitPts > 0 ? 99.9 : 0);
  const avgPtsPerTrade = totalTrades ? cumPts / totalTrades : 0;
  const avgWinPts = winCount ? grossProfitPts / winCount : 0;
  const avgLossPts = lossCount ? -(grossLossPts / lossCount) : 0;
  const payoffRatio = (lossCount && grossLossPts > 0) ? (avgWinPts / (grossLossPts / lossCount)) : 0;
  const netTwd = cumPts * pointValue;
  const maxDdTwd = maxDdPts * pointValue;
  const returnDdRatio = maxDdPts > 0 ? cumPts / maxDdPts : (cumPts > 0 ? 99 : 0);

  // Sharpe-like per-trade ratio scaled
  let sharpe = 0;
  if (keepDetails && trades.length >= 2) {
    const mean = avgPtsPerTrade;
    let sqSum = 0;
    for (let t = 0; t < trades.length; t++) {
      const diff = trades[t].netPts - mean;
      sqSum += diff * diff;
    }
    const std = Math.sqrt(sqSum / (trades.length - 1));
    if (std > 0) sharpe = (mean / std) * Math.sqrt(Math.min(250, trades.length));
  }

  return {
    summary: {
      barCount: n,
      startDate: bars[0]?.dateStr || '',
      endDate: bars[n - 1]?.dateStr || '',
      totalTrades,
      winCount,
      lossCount,
      winRate: Math.round(winRate * 10) / 10,
      netPts: Math.round(cumPts * 10) / 10,
      netTwd: Math.round(netTwd),
      maxDdPts: Math.round(maxDdPts * 10) / 10,
      maxDdTwd: Math.round(maxDdTwd),
      profitFactor: Math.round(profitFactor * 100) / 100,
      payoffRatio: Math.round(payoffRatio * 100) / 100,
      avgPtsPerTrade: Math.round(avgPtsPerTrade * 100) / 100,
      avgWinPts: Math.round(avgWinPts * 10) / 10,
      avgLossPts: Math.round(avgLossPts * 10) / 10,
      maxWinPts: Math.round(maxWinPts * 10) / 10,
      maxLossPts: Math.round(maxLossPts * 10) / 10,
      avgHoldBars: totalTrades ? Math.round((totalHoldBars / totalTrades) * 10) / 10 : 0,
      maxConsecWins,
      maxConsecLosses,
      returnDdRatio: Math.round(returnDdRatio * 100) / 100,
      sharpe: Math.round(sharpe * 100) / 100,
    },
    trades: keepDetails ? trades : [],
    equityCurve: keepDetails ? equityCurve : [],
  };
}

function buildFilterLabVariants(baseCfg) {
  // Clean baseline: Triple MA alignment with chosen MA lengths, direction, exit & costs,
  // stripping extra filters so each experiment cleanly isolates "what adding X changes".
  const cleanBase = {
    ...baseCfg,
    reqTriAlign: true,
    reqFreshAlign: false,
    reqGoldenCross: false,
    reqSlopeAll: false,
    reqSlopeSlow: false,
    reqMaExpand: false,
    reqCloseAboveMa: 'none',
    reqPrevBreakClose: false,
    reqCandleColor: false,
    minBodyRatio: 0,
    maxOpposingWickRatio: 100,
    minBodyPts: 0,
    maxRangePts: 0,
    maxBiasPct: 0,
    reqPullbackBounce: false,
    reqBreakoutN: 0,
    minVolRatio: 0,
  };

  return [
    {
      key: 'baseline',
      title: `基準線：純三線${baseCfg.direction === 'short' ? '空排' : '多排'}進場`,
      desc: `只判斷 MA${baseCfg.ma1} / MA${baseCfg.ma2} / MA${baseCfg.ma3} 順序排列（不加任何 K 棒或斜率濾網）`,
      patch: {},
      isBaseline: true,
    },
    {
      key: 'freshAlign',
      title: '+ 只在「剛排成三線」首根進場',
      desc: '必須上一根未多/空排、本根剛完成三線排列才出手，避免中途追價',
      patch: { reqFreshAlign: true },
    },
    {
      key: 'slopeAll',
      title: '+ 三條均線斜率全部同向',
      desc: `MA${baseCfg.ma1}、MA${baseCfg.ma2}、MA${baseCfg.ma3} 同時向上（做空則同時向下），濾除季線扣抵下彎假多頭`,
      patch: { reqSlopeAll: true },
    },
    {
      key: 'maExpand',
      title: '+ 均線發散濾網（動能擴大）',
      desc: `短中均線間距 |MA${baseCfg.ma1} - MA${baseCfg.ma2}| 較前一根擴大，專抓發散加速段`,
      patch: { reqMaExpand: true },
    },
    {
      key: 'candleStrong',
      title: '+ 實體 K 棒確認（同向色＋實體 ≥ 50%）',
      desc: '做多必收紅K且實體佔比 ≥ 50%（做空收黑K），濾掉十字線與無力震盪K',
      patch: { reqCandleColor: true, minBodyRatio: 50 },
    },
    {
      key: 'noWick',
      title: '+ 濾除長反向影線（影線 < 30%）',
      desc: '做多排除上影線超過震幅 30% 的留上影出貨 K（做空排除長下影線）',
      patch: { reqCandleColor: true, maxOpposingWickRatio: 30 },
    },
    {
      key: 'closeAllMa',
      title: `+ K棒收盤站穩 MA${baseCfg.ma1} 之上`,
      desc: `確認價格站穩短均 MA${baseCfg.ma1} 且與均線同側`,
      patch: { reqCloseAboveMa: 'ma1' },
    },
    {
      key: 'pullbackBounce',
      title: '+ 回踩均線支撐後轉強買點',
      desc: `盤中回測碰到 MA${baseCfg.ma1} 或 MA${baseCfg.ma2} 後收同向強勢 K 站上`,
      patch: { reqPullbackBounce: true },
    },
    {
      key: 'breakout5',
      title: '+ 突破近 5 根高/低點確認',
      desc: '在三線排列保護下，等待價格實質突破近 5 根區間才出手，減少盤整洗刷',
      patch: { reqBreakoutN: 5 },
    },
    {
      key: 'lowBias',
      title: `+ 乖離率防追高（距 MA${baseCfg.ma2} ≤ 0.8%）`,
      desc: `排除已經偏離 MA${baseCfg.ma2} 超過 0.8% 的過熱追價點`,
      patch: { maxBiasPct: 0.8 },
    },
    {
      key: 'volConfirm',
      title: '+ 爆量確認（量 > 20均量 × 1.2 倍）',
      desc: '搭配成交量放大 1.2 倍以上確認資金推升',
      patch: { minVolRatio: 1.2 },
    },
    {
      key: 'comboBest',
      title: '+ 組合拳（均線同向＋實體紅K≥45%＋無長影線）',
      desc: '常見實戰順勢過濾組合：三條均線同向走＋同向實體K＋無長反向影線',
      patch: { reqSlopeAll: true, reqCandleColor: true, minBodyRatio: 45, maxOpposingWickRatio: 35 },
    },
  ].map(v => ({
    ...v,
    cfg: { ...cleanBase, ...v.patch },
  }));
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  const reqId = msg.reqId;
  try {
    const cfg = msg.config || {};
    const t0 = performance.now();
    self.postMessage({ type: 'progress', reqId, message: '讀取歷史 K 線資料中…' });

    const bars = await loadBarsForBacktest(
      cfg.symbol || 'TXF',
      cfg.tf || '15m',
      Number(cfg.startYear) || 2023,
      Number(cfg.endYear) || 2026,
      cfg.session || 'all'
    );

    if (!bars.length) {
      self.postMessage({ type: 'error', reqId, error: '所選年份與盤別區間內沒有 K 線資料。' });
      return;
    }

    self.postMessage({ type: 'progress', reqId, message: `正在計算均線與模擬交易（共 ${bars.length.toLocaleString()} 根 K 棒）…` });

    const maType = cfg.maType || 'SMA';
    const ma1 = computeMA(bars, Number(cfg.ma1) || 5, maType);
    const ma2 = computeMA(bars, Number(cfg.ma2) || 20, maType);
    const ma3 = computeMA(bars, Number(cfg.ma3) || 60, maType);
    const avgVol = computeAvgVolume(bars, 20);

    if (msg.type === 'runFilterLab') {
      const variants = buildFilterLabVariants(cfg);
      const comparisons = [];
      let baseNetPts = 0;
      let baseDdPts = 0;
      let baseWinRate = 0;

      for (let k = 0; k < variants.length; k++) {
        const v = variants[k];
        const res = runBacktestOnPrepared(bars, ma1, ma2, ma3, avgVol, v.cfg, false);
        if (v.isBaseline) {
          baseNetPts = res.summary.netPts;
          baseDdPts = res.summary.maxDdPts;
          baseWinRate = res.summary.winRate;
        }
        comparisons.push({
          key: v.key,
          title: v.title,
          desc: v.desc,
          isBaseline: !!v.isBaseline,
          patch: v.patch,
          summary: res.summary,
          deltaPts: Math.round((res.summary.netPts - baseNetPts) * 10) / 10,
          deltaWinRate: Math.round((res.summary.winRate - baseWinRate) * 10) / 10,
          deltaDdPts: Math.round((res.summary.maxDdPts - baseDdPts) * 10) / 10,
        });
      }

      const elapsedMs = Math.round(performance.now() - t0);
      self.postMessage({
        type: 'labResult',
        reqId,
        elapsedMs,
        barCount: bars.length,
        startDate: bars[0].dateStr,
        endDate: bars[bars.length - 1].dateStr,
        comparisons,
      });
      return;
    }

    // Standard single backtest run: send bars + MAs + trades + equityCurve for interactive charting
    const result = runBacktestOnPrepared(bars, ma1, ma2, ma3, avgVol, cfg, true);
    const elapsedMs = Math.round(performance.now() - t0);

    self.postMessage({
      type: 'backtestResult',
      reqId,
      elapsedMs,
      config: cfg,
      summary: result.summary,
      trades: result.trades,
      equityCurve: result.equityCurve,
      chartData: {
        bars,
        ma1: Array.from(ma1),
        ma2: Array.from(ma2),
        ma3: Array.from(ma3),
      },
    });
  } catch (err) {
    self.postMessage({ type: 'error', reqId, error: String(err?.message || err) });
  }
};
