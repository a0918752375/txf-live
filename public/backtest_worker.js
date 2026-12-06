// Simplified Web Worker: User-tunable Moving Averages (slope, cross, alignment) + Basic K-bar filters
const TW_OFFSET_MS = 8 * 60 * 60 * 1000;
const CONTRACT_META = {
  TXF: { name: 'TXF 大台', mult: 200, dailyUrl: '/data/txf_1d.json' },
  MXF: { name: 'MXF 小台', mult: 50, dailyUrl: '/data/mxf_1d.json' },
  TMF: { name: 'TMF 微台', mult: 10, dailyUrl: '/data/tmf_1d.json' },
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
    return dailyCache.get(symbol).filter(b => {
      const yr = Number(b.dateStr.slice(0, 4));
      return yr >= startYear && yr <= endYear;
    });
  }

  const manifest = await ensureManifest();
  const available = (manifest.years || [])
    .filter(y => y.year >= startYear && y.year <= endYear)
    .sort((a, b) => a.year - b.year);

  const missing = available.filter(y => !yearRawCache.has(y.year));
  if (missing.length) {
    self.postMessage({ type: 'progress', message: `載入 ${missing.map(m => m.year).join(', ')} 年 5分K資料中…` });
    for (let i = 0; i < missing.length; i += 4) {
      const chunk = missing.slice(i, i + 4);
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

  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += bars[i].close;
    if (i >= period) sum -= bars[i - period].close;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function checkEntry(bars, i, mas, cfg) {
  if (i < 2) return 0;
  const b = bars[i];
  const lb = Math.max(1, Number(cfg.slopeLookback) || 1);
  if (i < lb) return 0;

  // Ensure all active MAs used are finite
  const v = [mas[0][i], mas[1][i], mas[2][i], mas[3][i]];
  const pv = [mas[0][i - 1], mas[1][i - 1], mas[2][i - 1], mas[3][i - 1]];

  const allowLong = cfg.direction === 'long' || cfg.direction === 'both';
  const allowShort = cfg.direction === 'short' || cfg.direction === 'both';

  function evalSide(side) {
    const isLong = side === 1;

    // 1. Multi-MA alignment condition: 'none', 'tri123' (MA1>MA2>MA3), 'tri234' (MA2>MA3>MA4), 'quad' (all 4)
    if (cfg.alignMode === 'tri123') {
      if (!Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) return false;
      if (isLong ? !(v[0] > v[1] && v[1] > v[2]) : !(v[0] < v[1] && v[1] < v[2])) return false;
    } else if (cfg.alignMode === 'tri234') {
      if (!Number.isFinite(v[1]) || !Number.isFinite(v[2]) || !Number.isFinite(v[3])) return false;
      if (isLong ? !(v[1] > v[2] && v[2] > v[3]) : !(v[1] < v[2] && v[2] < v[3])) return false;
    } else if (cfg.alignMode === 'quad') {
      if (!v.every(Number.isFinite)) return false;
      if (isLong ? !(v[0] > v[1] && v[1] > v[2] && v[2] > v[3]) : !(v[0] < v[1] && v[1] < v[2] && v[2] < v[3])) return false;
    }

    // 2. Per-MA slope checks: cfg.slopeReqs = [bool, bool, bool, bool] (must slope up on long / down on short)
    if (Array.isArray(cfg.slopeReqs)) {
      for (let idx = 0; idx < 4; idx++) {
        if (!cfg.slopeReqs[idx]) continue;
        const cur = mas[idx][i];
        const past = mas[idx][i - lb];
        if (!Number.isFinite(cur) || !Number.isFinite(past)) return false;
        if (isLong ? !(cur > past) : !(cur < past)) return false;
      }
    }

    // 3. Crossover check ("哪條正在穿過哪條")
    if (cfg.crossEnabled) {
      const fIdx = Number(cfg.crossFastIdx) || 0;
      const sIdx = Number(cfg.crossSlowIdx) || 1;
      if (fIdx !== sIdx) {
        const cf = mas[fIdx][i], pf = mas[fIdx][i - 1];
        const cs = mas[sIdx][i], ps = mas[sIdx][i - 1];
        if (!Number.isFinite(cf) || !Number.isFinite(pf) || !Number.isFinite(cs) || !Number.isFinite(ps)) return false;
        const crossed = isLong ? (pf <= ps && cf > cs) : (pf >= ps && cf < cs);
        if (!crossed) return false;
      }
    }

    // Optional second crossover rule
    if (cfg.cross2Enabled) {
      const fIdx = Number(cfg.cross2FastIdx) || 1;
      const sIdx = Number(cfg.cross2SlowIdx) || 2;
      if (fIdx !== sIdx) {
        const cf = mas[fIdx][i], pf = mas[fIdx][i - 1];
        const cs = mas[sIdx][i], ps = mas[sIdx][i - 1];
        if (!Number.isFinite(cf) || !Number.isFinite(pf) || !Number.isFinite(cs) || !Number.isFinite(ps)) return false;
        const crossed = isLong ? (pf <= ps && cf > cs) : (pf >= ps && cf < cs);
        if (!crossed) return false;
      }
    }

    // 4. Basic K-bar rules: price position relative to chosen MA + candle color
    if (cfg.closeVsMaIdx >= 0 && cfg.closeVsMaIdx <= 3) {
      const targetMa = v[cfg.closeVsMaIdx];
      if (!Number.isFinite(targetMa)) return false;
      if (isLong ? !(b.close > targetMa) : !(b.close < targetMa)) return false;
    }

    if (cfg.candleColorMode === 'same') {
      if (isLong ? !(b.close > b.open) : !(b.close < b.open)) return false;
    }

    return true;
  }

  if (allowLong && evalSide(1)) return 1;
  if (allowShort && evalSide(-1)) return -1;
  return 0;
}

function runBacktest(bars, mas, cfg) {
  const n = bars.length;
  const meta = CONTRACT_META[cfg.symbol] || CONTRACT_META.TXF;
  const pointValue = meta.mult * (cfg.lots || 1);
  const costPts = Number(cfg.costPts) || 0;
  const slPts = Number(cfg.stopLossPts) || 0;
  const tpPts = Number(cfg.takeProfitPts) || 0;
  const fillMode = cfg.fillMode || 'nextOpen';
  const maPeriods = cfg.maPeriods || [5, 10, 20, 60];

  let pos = 0;
  let entryIdx = -1;
  let entryPrice = 0;
  let pendingSig = 0;

  let cumPts = 0, peakPts = 0, maxDdPts = 0;
  let winCount = 0, lossCount = 0, grossWin = 0, grossLoss = 0, totalHold = 0;
  const trades = [];
  const equityCurve = n ? [{ idx: 0, ts: bars[0].ts, pts: 0, ddPts: 0 }] : [];

  function closeTrade(exitIdx, exitPrice, reason) {
    const rawPts = pos === 1 ? (exitPrice - entryPrice) : (entryPrice - exitPrice);
    const netPts = rawPts - costPts;
    const netTwd = netPts * pointValue;
    cumPts += netPts;
    if (cumPts > peakPts) peakPts = cumPts;
    const ddPts = peakPts - cumPts;
    if (ddPts > maxDdPts) maxDdPts = ddPts;

    const holdBars = Math.max(1, exitIdx - entryIdx);
    totalHold += holdBars;
    if (netPts > 0) {
      winCount++;
      grossWin += netPts;
    } else {
      lossCount++;
      grossLoss += Math.abs(netPts);
    }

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

    pos = 0;
    entryIdx = -1;
    entryPrice = 0;
  }

  for (let i = 0; i < n; i++) {
    const b = bars[i];

    if (fillMode === 'nextOpen' && pendingSig !== 0 && pos === 0) {
      pos = pendingSig;
      entryIdx = i;
      entryPrice = b.open;
      pendingSig = 0;
    } else {
      pendingSig = 0;
    }

    if (pos !== 0) {
      let exited = false;
      if (pos === 1) {
        if (slPts > 0 && b.low <= entryPrice - slPts) {
          closeTrade(i, Math.min(b.open, entryPrice - slPts), '停損出場');
          exited = true;
        } else if (tpPts > 0 && b.high >= entryPrice + tpPts) {
          closeTrade(i, Math.max(b.open, entryPrice + tpPts), '停利出場');
          exited = true;
        }
      } else {
        if (slPts > 0 && b.high >= entryPrice + slPts) {
          closeTrade(i, Math.max(b.open, entryPrice + slPts), '停損出場');
          exited = true;
        } else if (tpPts > 0 && b.low <= entryPrice - tpPts) {
          closeTrade(i, Math.min(b.open, entryPrice - tpPts), '停利出場');
          exited = true;
        }
      }

      if (!exited && i < n - 1) {
        let exitReason = '';
        if (cfg.exitType === 'priceBreakMa') {
          const mIdx = Math.max(0, Math.min(3, Number(cfg.exitMaIdx) || 1));
          const mv = mas[mIdx][i];
          if (Number.isFinite(mv)) {
            if (pos === 1 && b.close < mv) exitReason = `收盤跌破 MA${maPeriods[mIdx]}`;
            else if (pos === -1 && b.close > mv) exitReason = `收盤站上 MA${maPeriods[mIdx]}`;
          }
        } else if (cfg.exitType === 'maCrossExit') {
          const fIdx = Number(cfg.exitCrossFastIdx) || 0;
          const sIdx = Number(cfg.exitCrossSlowIdx) || 1;
          const fv = mas[fIdx][i], sv = mas[sIdx][i];
          if (Number.isFinite(fv) && Number.isFinite(sv)) {
            if (pos === 1 && fv < sv) exitReason = `MA${maPeriods[fIdx]} 跌破 MA${maPeriods[sIdx]}`;
            else if (pos === -1 && fv > sv) exitReason = `MA${maPeriods[fIdx]} 穿過 MA${maPeriods[sIdx]}`;
          }
        } else if (cfg.exitType === 'breakAlign') {
          const m1 = mas[0][i], m2 = mas[1][i], m3 = mas[2][i];
          if (Number.isFinite(m1) && Number.isFinite(m2) && Number.isFinite(m3)) {
            if (pos === 1 && !(m1 > m2 && m2 > m3)) exitReason = '三線多排破壞';
            else if (pos === -1 && !(m1 < m2 && m2 < m3)) exitReason = '三線空排破壞';
          }
        }

        if (exitReason) {
          if (fillMode === 'nextOpen') closeTrade(i + 1, bars[i + 1].open, exitReason);
          else closeTrade(i, b.close, exitReason);
        }
      }
    }

    if (pos === 0 && i < n - 1) {
      const sig = checkEntry(bars, i, mas, cfg);
      if (sig !== 0) {
        if (fillMode === 'nextOpen') {
          pendingSig = sig;
        } else {
          pos = sig;
          entryIdx = i;
          entryPrice = b.close;
        }
      }
    }
  }

  if (pos !== 0 && n > 0) closeTrade(n - 1, bars[n - 1].close, '期末平倉');

  const totalTrades = winCount + lossCount;
  const winRate = totalTrades ? (winCount / totalTrades) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 99.9 : 0);
  const avgPts = totalTrades ? cumPts / totalTrades : 0;
  const avgWin = winCount ? grossWin / winCount : 0;
  const avgLoss = lossCount ? -(grossLoss / lossCount) : 0;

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
      netTwd: Math.round(cumPts * pointValue),
      maxDdPts: Math.round(maxDdPts * 10) / 10,
      maxDdTwd: Math.round(maxDdPts * pointValue),
      profitFactor: Math.round(profitFactor * 100) / 100,
      avgPtsPerTrade: Math.round(avgPts * 100) / 100,
      avgWinPts: Math.round(avgWin * 10) / 10,
      avgLossPts: Math.round(avgLoss * 10) / 10,
      avgHoldBars: totalTrades ? Math.round((totalHold / totalTrades) * 10) / 10 : 0,
    },
    trades,
    equityCurve,
  };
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
      self.postMessage({ type: 'error', reqId, error: '所選區間內沒有 K 線資料。' });
      return;
    }

    const maType = cfg.maType || 'SMA';
    const periods = cfg.maPeriods || [5, 10, 20, 60];
    const mas = [
      computeMA(bars, Number(periods[0]) || 5, maType),
      computeMA(bars, Number(periods[1]) || 10, maType),
      computeMA(bars, Number(periods[2]) || 20, maType),
      computeMA(bars, Number(periods[3]) || 60, maType),
    ];

    const res = runBacktest(bars, mas, cfg);
    const elapsedMs = Math.round(performance.now() - t0);

    self.postMessage({
      type: 'backtestResult',
      reqId,
      elapsedMs,
      config: cfg,
      summary: res.summary,
      trades: res.trades,
      equityCurve: res.equityCurve,
      chartData: {
        bars,
        maPeriods: periods,
        mas: mas.map(a => Array.from(a)),
      },
    });
  } catch (err) {
    self.postMessage({ type: 'error', reqId, error: String(err?.message || err) });
  }
};
