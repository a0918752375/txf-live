// Web Worker for Fixed 5-SMA (5, 10, 20, 60, 240) Futures Strategy Backtesting
// Supports:
// - Single timeframe (5m, 15m, 30m, 60m, 1d) OR Dual timeframe (60K trend + 5K trigger)
// - Arbitrary per-SMA state: any / up / down (for each of 5, 10, 20, 60, 240)
// - Arbitrary SMA crossovers (which SMA crosses above/below which SMA)
// - Trigger timing: waitClose (after bar closes) vs touchPrice (exact intrabar trigger)
// - Exits: Long-Red Low (for long) / Long-Black High (for short) defense + break SMA + fixed SL/TP

const TW_OFFSET_MS = 8 * 60 * 60 * 1000;
const SMA_PERIODS = [5, 10, 20, 60, 240];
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

async function loadRaw5mYears(startYear, endYear) {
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
  return combined5m;
}

async function loadDailyBars(symbol, startYear, endYear) {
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

function computeAll5SMAs(bars) {
  const n = bars.length;
  return SMA_PERIODS.map(period => {
    const out = new Float64Array(n);
    out.fill(NaN);
    if (period <= 0 || n < period) return out;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += bars[i].close;
      if (i >= period) sum -= bars[i - period].close;
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  });
}

// Compute sum of previous (period - 1) closes for bar i, used for exact intrabar SMA touch calculation
function prevSumCloses(bars, i, period) {
  if (i < period - 1) return NaN;
  let s = 0;
  for (let k = i - period + 1; k < i; k++) s += bars[k].close;
  return s;
}

// Evaluate closed-bar MA rules on (bars, smas, idx) against a rule block
// side: 1 (Long) or -1 (Short)
function evalBlockAtClose(bars, smas, idx, rule, side) {
  const isLong = side === 1;
  const lb = Math.max(1, Number(rule.slopeLookback) || 1);
  if (idx < lb + 1) return false;

  const v = [smas[0][idx], smas[1][idx], smas[2][idx], smas[3][idx], smas[4][idx]];

  // 1. Alignment: 'none', 'tri123' (5/10/20), 'quad1234' (5/10/20/60), 'all5' (5/10/20/60/240), 'mid234' (10/20/60)
  if (rule.alignMode && rule.alignMode !== 'none') {
    let indices = [0, 1, 2];
    if (rule.alignMode === 'quad1234') indices = [0, 1, 2, 3];
    else if (rule.alignMode === 'all5') indices = [0, 1, 2, 3, 4];
    else if (rule.alignMode === 'mid234') indices = [1, 2, 3];
    for (let k = 0; k < indices.length; k++) {
      if (!Number.isFinite(v[indices[k]])) return false;
      if (k > 0) {
        const a = v[indices[k - 1]], b = v[indices[k]];
        if (isLong ? !(a > b) : !(a < b)) return false;
      }
    }
  }

  // 2. Per-SMA independent slope states: ['any'|'up'|'down', ...] for [5, 10, 20, 60, 240]
  // Note: If side === -1 and mirrorShort is enabled, 'up'/'down' automatically mirrors when direction==='both';
  // otherwise evaluates exact explicit user choice ('up' = rising, 'down' = falling)!
  const slopes = rule.slopes || ['any', 'any', 'any', 'any', 'any'];
  for (let m = 0; m < 5; m++) {
    const req = slopes[m];
    if (!req || req === 'any') continue;
    const cur = smas[m][idx];
    const past = smas[m][idx - lb];
    if (!Number.isFinite(cur) || !Number.isFinite(past)) return false;
    let targetDir = req; // 'up' or 'down'
    if (rule.mirrorForShort && !isLong) {
      targetDir = req === 'up' ? 'down' : 'up';
    }
    if (targetDir === 'up' && !(cur > past)) return false;
    if (targetDir === 'down' && !(cur < past)) return false;
  }

  // 3. Crossovers (array of { enabled, fastIdx, dir: 'up'|'down', slowIdx })
  const crosses = rule.crosses || [];
  for (let c = 0; c < crosses.length; c++) {
    const cr = crosses[c];
    if (!cr.enabled) continue;
    const f = Number(cr.fastIdx), s = Number(cr.slowIdx);
    if (f === s) continue;
    const cf = smas[f][idx], pf = smas[f][idx - 1];
    const cs = smas[s][idx], ps = smas[s][idx - 1];
    if (!Number.isFinite(cf) || !Number.isFinite(pf) || !Number.isFinite(cs) || !Number.isFinite(ps)) return false;
    let crossDir = cr.dir || 'up';
    if (rule.mirrorForShort && !isLong) {
      crossDir = crossDir === 'up' ? 'down' : 'up';
    }
    if (crossDir === 'up' && !(pf <= ps && cf > cs)) return false;
    if (crossDir === 'down' && !(pf >= ps && cf < cs)) return false;
  }

  // 4. Price vs chosen SMA & candle color
  if (rule.priceVsMaIdx >= 0 && rule.priceVsMaIdx <= 4) {
    const tv = v[rule.priceVsMaIdx];
    if (!Number.isFinite(tv)) return false;
    if (isLong ? !(bars[idx].close > tv) : !(bars[idx].close < tv)) return false;
  }

  if (rule.candleColor === 'same') {
    if (isLong ? !(bars[idx].close > bars[idx].open) : !(bars[idx].close < bars[idx].open)) return false;
  }

  return true;
}

// Compute exact intrabar fill price if triggerMode === 'touchPrice' on exec bar i!
// Returns null if not triggered intrabar, or exact fill price [low..high] if triggered.
function evalEntryTouchIntrabar(bars, smas, i, rule, side) {
  const isLong = side === 1;
  const b = bars[i];
  const lb = Math.max(1, Number(rule.slopeLookback) || 1);
  if (i < lb + 1) return null;

  // Determine valid price interval [loBound, hiBound] inside [b.low, b.high] where conditions hold
  // Start with full bar range [b.low, b.high]
  let reqMinP = b.low;
  let reqMaxP = b.high;

  // If crossover rule exists, solve exact crossing price P_cross for first enabled cross
  const crosses = (rule.crosses || []).filter(c => c.enabled && Number(c.fastIdx) !== Number(c.slowIdx));
  for (let c = 0; c < crosses.length; c++) {
    const cr = crosses[c];
    const f = Number(cr.fastIdx), s = Number(cr.slowIdx);
    const nf = SMA_PERIODS[f], ns = SMA_PERIODS[s];
    const pf = smas[f][i - 1], ps = smas[s][i - 1];
    if (!Number.isFinite(pf) || !Number.isFinite(ps)) return null;
    const sf = prevSumCloses(bars, i, nf);
    const ss = prevSumCloses(bars, i, ns);
    if (!Number.isFinite(sf) || !Number.isFinite(ss) || ns === nf) return null;

    // P_cross where MA_f(P) == MA_s(P)
    const pCross = (nf * ss - ns * sf) / (ns - nf);
    let crossDir = cr.dir || 'up';
    if (rule.mirrorForShort && !isLong) crossDir = crossDir === 'up' ? 'down' : 'up';

    if (crossDir === 'up') {
      if (pf > ps) return null; // already crossed earlier
      if (nf < ns) {
        // MA_f rises faster as P increases -> triggers as price reaches >= pCross
        if (b.high < pCross) return null;
        reqMinP = Math.max(reqMinP, pCross);
      } else {
        if (b.low > pCross) return null;
        reqMaxP = Math.min(reqMaxP, pCross);
      }
    } else {
      if (pf < ps) return null;
      if (nf < ns) {
        if (b.low > pCross) return null;
        reqMaxP = Math.min(reqMaxP, pCross);
      } else {
        if (b.high < pCross) return null;
        reqMinP = Math.max(reqMinP, pCross);
      }
    }
  }

  // Price vs SMA condition intrabar bound
  if (rule.priceVsMaIdx >= 0 && rule.priceVsMaIdx <= 4) {
    const pIdx = Number(rule.priceVsMaIdx);
    const nP = SMA_PERIODS[pIdx];
    const sumPrev = prevSumCloses(bars, i, nP);
    if (!Number.isFinite(sumPrev)) return null;
    // Price P > (sumPrev + P)/nP  <=>  P > sumPrev / (nP - 1)
    const maTouch = sumPrev / (nP - 1);
    if (isLong) reqMinP = Math.max(reqMinP, maTouch);
    else reqMaxP = Math.min(reqMaxP, maTouch);
  }

  // Candle color intrabar requirement
  if (rule.candleColor === 'same') {
    if (isLong) reqMinP = Math.max(reqMinP, b.open + 0.01);
    else reqMaxP = Math.min(reqMaxP, b.open - 0.01);
  }

  if (reqMinP > reqMaxP) return null;

  // Test fill price: if price moves from b.open into [reqMinP, reqMaxP], earliest touch is:
  // If b.open is already inside [reqMinP, reqMaxP], fill at b.open; else nearest boundary!
  let fillP;
  if (b.open < reqMinP) fillP = reqMinP;
  else if (b.open > reqMaxP) fillP = reqMaxP;
  else fillP = b.open;

  // Verify alignment & slope conditions hold at fillP
  const vAtP = SMA_PERIODS.map((per, idx) => {
    const sp = prevSumCloses(bars, i, per);
    return Number.isFinite(sp) ? (sp + fillP) / per : NaN;
  });

  if (rule.alignMode && rule.alignMode !== 'none') {
    let indices = [0, 1, 2];
    if (rule.alignMode === 'quad1234') indices = [0, 1, 2, 3];
    else if (rule.alignMode === 'all5') indices = [0, 1, 2, 3, 4];
    else if (rule.alignMode === 'mid234') indices = [1, 2, 3];
    for (let k = 0; k < indices.length; k++) {
      if (!Number.isFinite(vAtP[indices[k]])) return null;
      if (k > 0) {
        const a = vAtP[indices[k - 1]], bp = vAtP[indices[k]];
        if (isLong ? !(a > bp) : !(a < bp)) return null;
      }
    }
  }

  const slopes = rule.slopes || ['any', 'any', 'any', 'any', 'any'];
  for (let m = 0; m < 5; m++) {
    const req = slopes[m];
    if (!req || req === 'any') continue;
    const cur = vAtP[m];
    const past = smas[m][i - lb];
    if (!Number.isFinite(cur) || !Number.isFinite(past)) return null;
    let targetDir = req;
    if (rule.mirrorForShort && !isLong) targetDir = req === 'up' ? 'down' : 'up';
    if (targetDir === 'up' && !(cur > past)) return null;
    if (targetDir === 'down' && !(cur < past)) return null;
  }

  return Math.round(fillP * 100) / 100;
}

function runBacktestEngine(execBars, execSmas, bars60, smas60, cfg) {
  const n = execBars.length;
  const meta = CONTRACT_META[cfg.symbol] || CONTRACT_META.TXF;
  const pointValue = meta.mult * (cfg.lots || 1);
  const costPts = Number(cfg.costPts) || 0;
  const slPts = Number(cfg.stopLossPts) || 0;
  const tpPts = Number(cfg.takeProfitPts) || 0;
  const isTouchMode = cfg.triggerMode === 'touchPrice';
  const isDualMtf = cfg.tfMode === '60m_5m';
  const useLongCandleExit = !!cfg.useLongCandleExit;
  const longCandleBodyPts = Math.max(5, Number(cfg.longCandleBodyPts) || 35);
  const trailDefenseOnly = cfg.trailDefenseOnly !== false;

  // Map each 5m execBar[i] -> index of LAST CLOSED 60m bar strictly before current 60m bucket
  const closed60IdxFor5m = isDualMtf ? new Int32Array(n) : null;
  if (isDualMtf && bars60 && bars60.length) {
    let ptr = -1;
    for (let i = 0; i < n; i++) {
      const curBucket60 = Math.floor(execBars[i].ts / 3600000) * 3600000;
      while (ptr + 1 < bars60.length && bars60[ptr + 1].ts < curBucket60) {
        ptr++;
      }
      closed60IdxFor5m[i] = ptr;
    }
  }

  let pos = 0; // 1 = long, -1 = short, 0 = flat
  let entryIdx = -1;
  let entryPrice = 0;
  let defenseLvl = null; // 長紅低 (for long) or 長黑高 (for short)
  let defenseHistory = []; // track step segments for visualization
  let pendingSig = 0;
  let pendingSignalBarIdx = -1;

  let cumPts = 0, peakPts = 0, maxDdPts = 0;
  let winCount = 0, lossCount = 0, grossWin = 0, grossLoss = 0, totalHold = 0;
  const trades = [];
  const equityCurve = n ? [{ idx: 0, ts: execBars[0].ts, pts: 0, ddPts: 0 }] : [];
  const dailyPnls = [];
  let prevDayMtmEq = 0;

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
      winCount++; grossWin += netPts;
    } else {
      lossCount++; grossLoss += Math.abs(netPts);
    }

    trades.push({
      id: trades.length + 1,
      side: pos === 1 ? '多' : '空',
      entryIdx,
      exitIdx,
      entryTime: `${execBars[entryIdx].dateStr} ${execBars[entryIdx].timeStr}`,
      exitTime: `${execBars[exitIdx].dateStr} ${execBars[exitIdx].timeStr}`,
      entryPrice: Math.round(entryPrice * 100) / 100,
      exitPrice: Math.round(exitPrice * 100) / 100,
      rawPts: Math.round(rawPts * 100) / 100,
      netPts: Math.round(netPts * 100) / 100,
      netTwd: Math.round(netTwd),
      cumPts: Math.round(cumPts * 100) / 100,
      holdBars,
      reason,
      defenseTrail: defenseHistory,
    });
    equityCurve.push({
      idx: exitIdx,
      ts: execBars[exitIdx].ts,
      pts: Math.round(cumPts * 100) / 100,
      ddPts: Math.round(ddPts * 100) / 100,
    });

    pos = 0;
    entryIdx = -1;
    entryPrice = 0;
    defenseLvl = null;
    defenseHistory = [];
  }

  function maybeUpdateDefenseFromBar(barIdx) {
    if (!useLongCandleExit || barIdx < 0 || barIdx >= n) return;
    const b = execBars[barIdx];
    const body = b.close - b.open;
    if (pos === 1 && body >= longCandleBodyPts) {
      const nextLvl = trailDefenseOnly && defenseLvl !== null ? Math.max(defenseLvl, b.low) : b.low;
      if (nextLvl !== defenseLvl) {
        defenseLvl = nextLvl;
        defenseHistory.push({ idx: barIdx, lvl: defenseLvl });
      }
    } else if (pos === -1 && -body >= longCandleBodyPts) {
      const nextLvl = trailDefenseOnly && defenseLvl !== null ? Math.min(defenseLvl, b.high) : b.high;
      if (nextLvl !== defenseLvl) {
        defenseLvl = nextLvl;
        defenseHistory.push({ idx: barIdx, lvl: defenseLvl });
      }
    }
  }

  const allowLong = cfg.direction === 'long' || cfg.direction === 'both';
  const allowShort = cfg.direction === 'short' || cfg.direction === 'both';

  // Mirror rules for short when direction === 'both' so a single setup works symmetrically
  const execRule = { ...cfg.execRule, mirrorForShort: cfg.direction === 'both' };
  const rule60 = cfg.rule60 ? { ...cfg.rule60, mirrorForShort: cfg.direction === 'both' } : null;

  for (let i = 0; i < n; i++) {
    const b = execBars[i];

    // 1. Execute pending signal from closed bar i-1 (Wait-Close mode) at bar i open
    if (!isTouchMode && pendingSig !== 0 && pos === 0) {
      pos = pendingSig;
      entryIdx = i;
      entryPrice = b.open;
      defenseLvl = null;
      defenseHistory = [];
      if (pendingSignalBarIdx >= 0) maybeUpdateDefenseFromBar(pendingSignalBarIdx);
      pendingSig = 0;
      pendingSignalBarIdx = -1;
    } else {
      pendingSig = 0;
      pendingSignalBarIdx = -1;
    }

    // 2. Manage open position
    if (pos !== 0) {
      let exited = false;

      // 2a. Fixed SL / TP (always checked intrabar against H/L)
      if (pos === 1) {
        if (slPts > 0 && b.low <= entryPrice - slPts) {
          closeTrade(i, Math.min(b.open, entryPrice - slPts), '固定停損');
          exited = true;
        } else if (tpPts > 0 && b.high >= entryPrice + tpPts) {
          closeTrade(i, Math.max(b.open, entryPrice + tpPts), '固定停利');
          exited = true;
        }
      } else {
        if (slPts > 0 && b.high >= entryPrice + slPts) {
          closeTrade(i, Math.max(b.open, entryPrice + slPts), '固定停損');
          exited = true;
        } else if (tpPts > 0 && b.low <= entryPrice - tpPts) {
          closeTrade(i, Math.min(b.open, entryPrice - tpPts), '固定停利');
          exited = true;
        }
      }

      // 2b. 長紅低 / 長黑高 Defense Exit
      if (!exited && useLongCandleExit && defenseLvl !== null) {
        if (isTouchMode) {
          if (pos === 1 && b.low <= defenseLvl) {
            closeTrade(i, Math.min(b.open, defenseLvl), `破長紅低(${defenseLvl})`);
            exited = true;
          } else if (pos === -1 && b.high >= defenseLvl) {
            closeTrade(i, Math.max(b.open, defenseLvl), `過長黑高(${defenseLvl})`);
            exited = true;
          }
        } else if (i < n - 1) {
          if (pos === 1 && b.close < defenseLvl) {
            closeTrade(i + 1, execBars[i + 1].open, `收破長紅低(${defenseLvl})`);
            exited = true;
          } else if (pos === -1 && b.close > defenseLvl) {
            closeTrade(i + 1, execBars[i + 1].open, `收過長黑高(${defenseLvl})`);
            exited = true;
          }
        }
      }

      // 2c. Break Chosen SMA Exit
      if (!exited && cfg.useMaExit) {
        const exitMaIdx = Math.max(0, Math.min(4, Number(cfg.exitMaIdx) || 2));
        const exitPer = SMA_PERIODS[exitMaIdx];
        if (isTouchMode) {
          const sp = prevSumCloses(execBars, i, exitPer);
          if (Number.isFinite(sp)) {
            const touchMaLvl = sp / (exitPer - 1);
            if (pos === 1 && b.low <= touchMaLvl && b.open > touchMaLvl - 1e-6) {
              closeTrade(i, Math.round(Math.min(b.open, touchMaLvl) * 100) / 100, `觸破 SMA${exitPer}`);
              exited = true;
            } else if (pos === 1 && b.open < touchMaLvl) {
              closeTrade(i, b.open, `開破 SMA${exitPer}`);
              exited = true;
            } else if (pos === -1 && b.high >= touchMaLvl && b.open < touchMaLvl + 1e-6) {
              closeTrade(i, Math.round(Math.max(b.open, touchMaLvl) * 100) / 100, `觸上 SMA${exitPer}`);
              exited = true;
            } else if (pos === -1 && b.open > touchMaLvl) {
              closeTrade(i, b.open, `開過 SMA${exitPer}`);
              exited = true;
            }
          }
        } else if (i < n - 1) {
          const mv = execSmas[exitMaIdx][i];
          if (Number.isFinite(mv)) {
            if (pos === 1 && b.close < mv) {
              closeTrade(i + 1, execBars[i + 1].open, `收破 SMA${exitPer}`);
              exited = true;
            } else if (pos === -1 && b.close > mv) {
              closeTrade(i + 1, execBars[i + 1].open, `收上 SMA${exitPer}`);
              exited = true;
            }
          }
        }
      }

      // If still holding after bar i close checks, update 長紅低/長黑高 from bar i!
      if (!exited) {
        maybeUpdateDefenseFromBar(i);
      }
    }

    // 3. Evaluate Entry if flat
    if (pos === 0 && i < n - 1) {
      // Check 60K trend gate first if dual-timeframe mode
      const idx60 = isDualMtf ? closed60IdxFor5m[i] : -1;
      const long60Ok = !isDualMtf || (idx60 >= 0 && evalBlockAtClose(bars60, smas60, idx60, rule60, 1));
      const short60Ok = !isDualMtf || (idx60 >= 0 && evalBlockAtClose(bars60, smas60, idx60, rule60, -1));

      if (isTouchMode) {
        let enteredTouch = false;
        if (allowLong && long60Ok) {
          const fillP = evalEntryTouchIntrabar(execBars, execSmas, i, execRule, 1);
          if (fillP !== null) {
            pos = 1; entryIdx = i; entryPrice = fillP;
            defenseLvl = null; defenseHistory = [];
            maybeUpdateDefenseFromBar(i);
            enteredTouch = true;
          }
        }
        if (!enteredTouch && allowShort && short60Ok) {
          const fillP = evalEntryTouchIntrabar(execBars, execSmas, i, execRule, -1);
          if (fillP !== null) {
            pos = -1; entryIdx = i; entryPrice = fillP;
            defenseLvl = null; defenseHistory = [];
            maybeUpdateDefenseFromBar(i);
          }
        }
      } else {
        // Wait for bar i close -> enters at next bar i+1 open
        if (allowLong && long60Ok && evalBlockAtClose(execBars, execSmas, i, execRule, 1)) {
          pendingSig = 1;
          pendingSignalBarIdx = i;
        } else if (allowShort && short60Ok && evalBlockAtClose(execBars, execSmas, i, execRule, -1)) {
          pendingSig = -1;
          pendingSignalBarIdx = i;
        }
      }
    }

    // Track mark-to-market daily PnL at day boundary (excluding final bar until post-close settle below)
    if (i < n - 1 && execBars[i].dateStr !== execBars[i + 1].dateStr) {
      const openUnrealized = pos !== 0 ? (pos === 1 ? (b.close - entryPrice) : (entryPrice - b.close)) : 0;
      const mtmEq = cumPts + openUnrealized;
      dailyPnls.push(mtmEq - prevDayMtmEq);
      prevDayMtmEq = mtmEq;
    }
  }

  if (pos !== 0 && n > 0) closeTrade(n - 1, execBars[n - 1].close, '期末平倉');
  if (n > 0) {
    dailyPnls.push(cumPts - prevDayMtmEq);
  }

  const totalTrades = winCount + lossCount;
  const winRate = totalTrades ? (winCount / totalTrades) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 99.9 : 0);
  const avgPts = totalTrades ? cumPts / totalTrades : 0;
  const avgWin = winCount ? grossWin / winCount : 0;
  const avgLoss = lossCount ? -(grossLoss / lossCount) : 0;

  let sharpeRatio = 0;
  if (dailyPnls.length >= 2) {
    const dMean = dailyPnls.reduce((a, b) => a + b, 0) / dailyPnls.length;
    let dVar = 0;
    for (let d = 0; d < dailyPnls.length; d++) {
      const diff = dailyPnls[d] - dMean;
      dVar += diff * diff;
    }
    const dStd = Math.sqrt(dVar / (dailyPnls.length - 1));
    if (dStd > 0) sharpeRatio = (dMean / dStd) * Math.sqrt(252);
  }

  return {
    summary: {
      barCount: n,
      tradingDays: dailyPnls.length,
      startDate: execBars[0]?.dateStr || '',
      endDate: execBars[n - 1]?.dateStr || '',
      totalTrades,
      winCount,
      lossCount,
      winRate: Math.round(winRate * 10) / 10,
      netPts: Math.round(cumPts * 10) / 10,
      netTwd: Math.round(cumPts * pointValue),
      maxDdPts: Math.round(maxDdPts * 10) / 10,
      maxDdTwd: Math.round(maxDdPts * pointValue),
      profitFactor: Math.round(profitFactor * 100) / 100,
      sharpeRatio: Math.round(sharpeRatio * 100) / 100,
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

    const sY = Number(cfg.startYear) || 2023;
    const eY = Number(cfg.endYear) || 2026;
    const session = cfg.session || 'all';
    const tfMode = cfg.tfMode || '60m';

    let execBars = [];
    let bars60 = null;
    let smas60 = null;

    if (tfMode === '1d' && session === 'day') {
      execBars = await loadDailyBars(cfg.symbol || 'TXF', sY, eY);
    } else {
      const raw5m = await loadRaw5mYears(sY, eY);
      if (tfMode === '60m_5m') {
        execBars = aggregate5mBars(raw5m, '5m', session);
        bars60 = aggregate5mBars(raw5m, '60m', session);
        smas60 = computeAll5SMAs(bars60);
      } else {
        execBars = aggregate5mBars(raw5m, tfMode, session);
      }
    }

    if (!execBars.length) {
      self.postMessage({ type: 'error', reqId, error: '所選年份與盤別區間內沒有 K 線資料。' });
      return;
    }

    self.postMessage({ type: 'progress', reqId, message: `計算 SMA 5/10/20/60/240 與模擬回測中（${execBars.length.toLocaleString()} 根）…` });

    const execSmas = computeAll5SMAs(execBars);
    const res = runBacktestEngine(execBars, execSmas, bars60, smas60, cfg);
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
        bars: execBars,
        maPeriods: SMA_PERIODS,
        smas: execSmas.map(a => Array.from(a)),
      },
    });
  } catch (err) {
    self.postMessage({ type: 'error', reqId, error: String(err?.message || err) });
  }
};
