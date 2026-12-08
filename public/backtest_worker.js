// Web Worker: Composable Condition-Builder Futures Backtesting Engine
// Fixed SMAs: 5, 10, 20, 60, 240
// Evaluates dynamic user-assembled lists of entryConditions and exitConditions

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
let cachedExecBars = [];
let cachedExecSmas = [];
let cachedBars60 = [];
let cachedSmas60 = [];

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
  const filtered = sessionFilter === 'all' ? bars5m : bars5m.filter(b => b.session === sessionFilter);
  if (tf === '5m') return filtered;

  const tfMinutes = tf === '15m' ? 15 : tf === '30m' ? 30 : tf === '60m' ? 60 : 1440;
  const map = new Map();
  for (let i = 0; i < filtered.length; i++) {
    const b = filtered[i];
    let bucketTs, dateStr, timeStr;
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

function getThirdWedSettlement(y, m) {
  const dow1 = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const settleDay = 15 + ((3 - dow1 + 7) % 7);
  const ts = Date.UTC(y, m - 1, settleDay, 13, 30, 0) - TW_OFFSET_MS;
  const dateStr = `${y}-${String(m).padStart(2, '0')}-${String(settleDay).padStart(2, '0')}`;
  return { ts, dateStr };
}

function resolveContractSettlement(entryBar, isDaily) {
  const p = getTaiwanParts(entryBar.ts);
  let info = getThirdWedSettlement(p.y, p.m);
  const pastThisMonth = isDaily ? (entryBar.dateStr > info.dateStr) : (entryBar.ts >= info.ts);
  if (pastThisMonth) {
    const ny = p.m === 12 ? p.y + 1 : p.y;
    const nm = p.m === 12 ? 1 : p.m + 1;
    info = getThirdWedSettlement(ny, nm);
  }
  return info;
}

async function ensureManifest() {
  if (manifestCache) return manifestCache;
  const res = await fetch('/data/txf_5m/manifest.json', { cache: 'no-store' });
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
        const cacheOpt = item.year >= 2026 ? 'no-store' : 'default';
        const res = await fetch(item.url, { cache: cacheOpt });
        if (!res.ok) return { year: item.year, bars: [] };
        const json = await res.json();
        return { year: item.year, bars: Array.isArray(json.bars) ? json.bars : [] };
      }));
      loaded.forEach(item => yearRawCache.set(item.year, item.bars.map(rawRowToBar5m)));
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
    const res = await fetch(meta.dailyUrl, { cache: 'no-store' });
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

function prevSumCloses(bars, i, period) {
  if (i < period - 1) return NaN;
  let s = 0;
  for (let k = i - period + 1; k < i; k++) s += bars[k].close;
  return s;
}

function computePrefixAbsBodies(bars) {
  const pref = new Float64Array(bars.length + 1);
  for (let i = 0; i < bars.length; i++) {
    pref[i + 1] = pref[i] + Math.abs(bars[i].close - bars[i].open);
  }
  return pref;
}

function computeAbsBodies(bars) {
  const arr = new Float64Array(bars.length);
  for (let i = 0; i < bars.length; i++) {
    arr[i] = Math.abs(bars[i].close - bars[i].open);
  }
  return arr;
}

function avgPrevBody(bars, idx, lookbackN) {
  const N = Math.max(1, Number(lookbackN) || 20);
  if (idx < 3) return NaN;
  const pref = bars._prefBody || (bars._prefBody = computePrefixAbsBodies(bars));
  const start = Math.max(0, idx - N);
  const cnt = idx - start;
  return cnt > 0 ? (pref[idx] - pref[start]) / cnt : NaN;
}

function prevBodyQuantile(bars, idx, lookbackN, pr) {
  const N = Math.max(1, Number(lookbackN) || 20);
  const pct = Number(pr) || 0;
  if (idx < 3 || pct <= 0) return NaN;
  const bodies = bars._absBodies || (bars._absBodies = computeAbsBodies(bars));
  const start = Math.max(0, idx - N);
  const cnt = idx - start;
  if (cnt < 3) return NaN;
  const win = bodies.slice(start, idx);
  win.sort();
  const k = Math.min(cnt - 1, Math.max(0, Math.ceil((Math.min(100, pct) / 100) * cnt) - 1));
  return win[k];
}

function resolveRelativeBodyThreshold(bars, idx, mode, lookbackN, prVal, multVal) {
  if (mode === 'pr') {
    const pct = Number(prVal) || 0;
    return pct > 0 ? prevBodyQuantile(bars, idx, lookbackN, pct) : 0;
  }
  if (mode === 'mult') {
    const mult = Number(multVal) || 0;
    if (mult <= 0) return 0;
    const avgB = avgPrevBody(bars, idx, lookbackN);
    return Number.isFinite(avgB) ? avgB * mult : NaN;
  }
  return 0;
}

function resolveMaIdx(val, fallback = 0) {
  const n = (val === undefined || val === null || val === '') ? fallback : Number(val);
  return Math.max(0, Math.min(4, Number.isFinite(n) ? n : fallback));
}

function getAlignIndices(preset) {
  if (preset === 'tri123') return [0, 1, 2];       // 5, 10, 20
  if (preset === 'mid234') return [1, 2, 3];       // 10, 20, 60
  if (preset === 'quad1234') return [0, 1, 2, 3];  // 5, 10, 20, 60
  if (preset === 'all5') return [0, 1, 2, 3, 4];   // 5, 10, 20, 60, 240
  return [0, 1, 2];
}

// Evaluate ONE entry condition at closed bar idx
function evalSingleEntryClose(bars, smas, idx, cond, isLong) {
  if (idx < 2) return false;
  const b = bars[idx];

  switch (cond.kind) {
    case 'maAlign': {
      if (cond.preset === 'pair') {
        const a = resolveMaIdx(cond.maA, 0), bIdx = resolveMaIdx(cond.maB, 2);
        const va = smas[a][idx], vb = smas[bIdx][idx];
        if (!Number.isFinite(va) || !Number.isFinite(vb)) return false;
        const wantAbove = cond.alignDir === 'bear' ? false : (cond.alignDir === 'bull' ? true : isLong);
        return wantAbove ? va > vb : va < vb;
      }
      const indices = getAlignIndices(cond.preset);
      const wantBull = cond.alignDir === 'bear' ? false : (cond.alignDir === 'bull' ? true : isLong);
      for (let k = 0; k < indices.length; k++) {
        const v = smas[indices[k]][idx];
        if (!Number.isFinite(v)) return false;
        if (k > 0) {
          const prevV = smas[indices[k - 1]][idx];
          if (wantBull ? !(prevV > v) : !(prevV < v)) return false;
        }
      }
      return true;
    }

    case 'maSlope': {
      const mIdx = resolveMaIdx(cond.maIdx, 0);
      const lb = Math.max(1, Number(cond.lookback) || 1);
      if (idx < lb) return false;
      const cur = smas[mIdx][idx], past = smas[mIdx][idx - lb];
      if (!Number.isFinite(cur) || !Number.isFinite(past)) return false;
      const dir = cond.dir === 'down' ? 'down' : 'up';
      return dir === 'up' ? cur > past : cur < past;
    }

    case 'maCross': {
      const f = resolveMaIdx(cond.fastIdx, 0), s = resolveMaIdx(cond.slowIdx, 2);
      if (f === s) return false;
      const cf = smas[f][idx], pf = smas[f][idx - 1];
      const cs = smas[s][idx], ps = smas[s][idx - 1];
      if (!Number.isFinite(cf) || !Number.isFinite(pf) || !Number.isFinite(cs) || !Number.isFinite(ps)) return false;
      const dir = cond.dir === 'down' ? 'down' : 'up';
      return dir === 'up' ? (pf <= ps && cf > cs) : (pf >= ps && cf < cs);
    }

    case 'priceVsMa': {
      const mIdx = resolveMaIdx(cond.maIdx, 0);
      const mv = smas[mIdx][idx];
      if (!Number.isFinite(mv)) return false;
      const side = cond.side === 'below' ? 'below' : 'above';
      return side === 'above' ? b.close > mv : b.close < mv;
    }

    case 'candlePattern': {
      const body = b.close - b.open;
      const absBody = Math.abs(body);
      const range = Math.max(1, b.high - b.low);
      if (cond.color === 'red' && !(body > 0)) return false;
      if (cond.color === 'black' && !(body < 0)) return false;
      if (cond.minBodyPts > 0 && absBody < Number(cond.minBodyPts)) return false;
      if (cond.minBodyPct > 0 && (absBody / range) * 100 < Number(cond.minBodyPct)) return false;
      const relMode = cond.relMode || ((cond.relMult || 0) > 0 && !(cond.relPr > 0) ? 'mult' : 'pr');
      const isLt = relMode === 'prLt';
      const thMode = isLt ? 'pr' : relMode;
      const hasRel = thMode === 'pr' ? (cond.relPr || 0) > 0 : (cond.relMult || 0) > 0;
      if (hasRel) {
        const th = resolveRelativeBodyThreshold(bars, idx, thMode, cond.relLookback || 20, cond.relPr, cond.relMult);
        if (!Number.isFinite(th)) return false;
        if (isLt ? !(absBody < Math.max(0.01, th)) : !(absBody >= Math.max(0.01, th))) return false;
      }
      return true;
    }

    case 'breakoutN': {
      const nBars = Math.max(1, Number(cond.barsN) || 5);
      if (idx < nBars) return false;
      const dir = cond.dir === 'breakLow' ? 'breakLow' : 'breakHigh';
      if (dir === 'breakHigh') {
        let maxH = -Infinity;
        for (let j = idx - nBars; j < idx; j++) if (bars[j].high > maxH) maxH = bars[j].high;
        return b.close > maxH;
      } else {
        let minL = Infinity;
        for (let j = idx - nBars; j < idx; j++) if (bars[j].low < minL) minL = bars[j].low;
        return b.close < minL;
      }
    }

    case 'maBiasLimit': {
      const mIdx = resolveMaIdx(cond.maIdx, 2);
      const mv = smas[mIdx][idx];
      if (!Number.isFinite(mv) || mv === 0) return false;
      const maxPts = Number(cond.maxPts) || 0;
      if (maxPts > 0 && Math.abs(b.close - mv) > maxPts) return false;
      return true;
    }

    default:
      return true;
  }
}

// Solve intrabar fill price for all exec-timeframe entry conditions on bar i when triggerMode === 'touchPrice'
function evalExecEntryIntrabar(bars, smas, i, execConds, isLong) {
  const b = bars[i];
  let reqMinP = b.low;
  let reqMaxP = b.high;

  for (let c = 0; c < execConds.length; c++) {
    const cond = execConds[c];
    if (cond.kind === 'maCross') {
      const f = resolveMaIdx(cond.fastIdx, 0), s = resolveMaIdx(cond.slowIdx, 2);
      if (f === s) return null;
      const nf = SMA_PERIODS[f], ns = SMA_PERIODS[s];
      const pf = smas[f][i - 1], ps = smas[s][i - 1];
      if (!Number.isFinite(pf) || !Number.isFinite(ps)) return null;
      const sf = prevSumCloses(bars, i, nf), ss = prevSumCloses(bars, i, ns);
      if (!Number.isFinite(sf) || !Number.isFinite(ss) || ns === nf) return null;
      const pCross = (nf * ss - ns * sf) / (ns - nf);
      const dir = cond.dir === 'down' ? 'down' : 'up';
      if (dir === 'up') {
        if (pf > ps) return null;
        if (nf < ns) {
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
    } else if (cond.kind === 'priceVsMa') {
      const mIdx = Math.max(0, Math.min(4, Number(cond.maIdx) || 0));
      const nP = SMA_PERIODS[mIdx];
      const sp = prevSumCloses(bars, i, nP);
      if (!Number.isFinite(sp)) return null;
      const lvl = sp / (nP - 1);
      if (cond.side === 'below') reqMaxP = Math.min(reqMaxP, lvl);
      else reqMinP = Math.max(reqMinP, lvl);
    } else if (cond.kind === 'candlePattern') {
      let reqPts = Math.max(0.01, Number(cond.minBodyPts) || 0);
      const relMode = cond.relMode || ((cond.relMult || 0) > 0 && !(cond.relPr > 0) ? 'mult' : 'pr');
      const isLt = relMode === 'prLt';
      const thMode = isLt ? 'pr' : relMode;
      const hasRel = thMode === 'pr' ? (cond.relPr || 0) > 0 : (cond.relMult || 0) > 0;
      let maxPtsCap = Infinity;
      if (hasRel) {
        const th = resolveRelativeBodyThreshold(bars, i, thMode, cond.relLookback || 20, cond.relPr, cond.relMult);
        if (!Number.isFinite(th)) return null;
        if (isLt) maxPtsCap = Math.max(0, th - 0.01);
        else reqPts = Math.max(reqPts, th);
      }
      if (maxPtsCap < reqPts) return null;
      if (cond.color === 'red') {
        reqMinP = Math.max(reqMinP, b.open + reqPts);
        if (Number.isFinite(maxPtsCap)) reqMaxP = Math.min(reqMaxP, b.open + maxPtsCap);
      } else if (cond.color === 'black') {
        reqMaxP = Math.min(reqMaxP, b.open - reqPts);
        if (Number.isFinite(maxPtsCap)) reqMinP = Math.max(reqMinP, b.open - maxPtsCap);
      } else {
        if (reqPts > 0.01) {
          if (isLong) reqMinP = Math.max(reqMinP, b.open + reqPts);
          else reqMaxP = Math.min(reqMaxP, b.open - reqPts);
        }
        if (Number.isFinite(maxPtsCap)) {
          reqMinP = Math.max(reqMinP, b.open - maxPtsCap);
          reqMaxP = Math.min(reqMaxP, b.open + maxPtsCap);
        }
      }
    } else if (cond.kind === 'breakoutN') {
      const nBars = Math.max(1, Number(cond.barsN) || 5);
      if (i < nBars) return null;
      if (cond.dir === 'breakLow') {
        let minL = Infinity;
        for (let j = i - nBars; j < i; j++) if (bars[j].low < minL) minL = bars[j].low;
        reqMaxP = Math.min(reqMaxP, minL);
      } else {
        let maxH = -Infinity;
        for (let j = i - nBars; j < i; j++) if (bars[j].high > maxH) maxH = bars[j].high;
        reqMinP = Math.max(reqMinP, maxH);
      }
    } else if (cond.kind === 'maAlign') {
      const applyPairBound = (idxA, idxB, wantAbove) => {
        const na = SMA_PERIODS[idxA], nb = SMA_PERIODS[idxB];
        if (na === nb) return true;
        const sa = prevSumCloses(bars, i, na), sb = prevSumCloses(bars, i, nb);
        if (!Number.isFinite(sa) || !Number.isFinite(sb)) return false;
        const pEq = (na * sb - nb * sa) / (nb - na);
        if (nb > na) {
          if (wantAbove) reqMinP = Math.max(reqMinP, pEq + 0.01);
          else reqMaxP = Math.min(reqMaxP, pEq - 0.01);
        } else {
          if (wantAbove) reqMaxP = Math.min(reqMaxP, pEq - 0.01);
          else reqMinP = Math.max(reqMinP, pEq + 0.01);
        }
        return true;
      };
      if (cond.preset === 'pair') {
        const wantAbove = cond.alignDir === 'bear' ? false : (cond.alignDir === 'bull' ? true : isLong);
        if (!applyPairBound(resolveMaIdx(cond.maA, 0), resolveMaIdx(cond.maB, 2), wantAbove)) return null;
      } else {
        const indices = getAlignIndices(cond.preset);
        const wantBull = cond.alignDir === 'bear' ? false : (cond.alignDir === 'bull' ? true : isLong);
        for (let k = 1; k < indices.length; k++) {
          if (!applyPairBound(indices[k - 1], indices[k], wantBull)) return null;
        }
      }
    } else if (cond.kind === 'maSlope') {
      const mIdx = resolveMaIdx(cond.maIdx, 0);
      const per = SMA_PERIODS[mIdx];
      const lb = Math.max(1, Number(cond.lookback) || 1);
      if (i < lb) return null;
      const past = smas[mIdx][i - lb];
      const sp = prevSumCloses(bars, i, per);
      if (!Number.isFinite(past) || !Number.isFinite(sp)) return null;
      const pSlope = per * past - sp;
      if (cond.dir === 'down') reqMaxP = Math.min(reqMaxP, pSlope - 0.01);
      else reqMinP = Math.max(reqMinP, pSlope + 0.01);
    } else if (cond.kind === 'maBiasLimit') {
      const mIdx = resolveMaIdx(cond.maIdx, 2);
      const per = SMA_PERIODS[mIdx];
      const maxPts = Number(cond.maxPts) || 0;
      const sp = prevSumCloses(bars, i, per);
      if (!Number.isFinite(sp)) return null;
      if (maxPts > 0) {
        reqMinP = Math.max(reqMinP, (sp - per * maxPts) / (per - 1));
        reqMaxP = Math.min(reqMaxP, (sp + per * maxPts) / (per - 1));
      }
    }
  }

  if (reqMinP > reqMaxP) return null;

  let fillP;
  if (b.open < reqMinP) fillP = reqMinP;
  else if (b.open > reqMaxP) fillP = reqMaxP;
  else fillP = b.open;

  // Verify MA values at fillP for maAlign, maSlope, maBiasLimit
  const vAtP = SMA_PERIODS.map((per) => {
    const sp = prevSumCloses(bars, i, per);
    return Number.isFinite(sp) ? (sp + fillP) / per : NaN;
  });

  for (let c = 0; c < execConds.length; c++) {
    const cond = execConds[c];
    if (cond.kind === 'maAlign') {
      if (cond.preset === 'pair') {
        const va = vAtP[resolveMaIdx(cond.maA, 0)], vb = vAtP[resolveMaIdx(cond.maB, 2)];
        if (!Number.isFinite(va) || !Number.isFinite(vb)) return null;
        const wantAbove = cond.alignDir === 'bear' ? false : (cond.alignDir === 'bull' ? true : isLong);
        if (wantAbove ? !(va > vb) : !(va < vb)) return null;
      } else {
        const indices = getAlignIndices(cond.preset);
        const wantBull = cond.alignDir === 'bear' ? false : (cond.alignDir === 'bull' ? true : isLong);
        for (let k = 0; k < indices.length; k++) {
          const v = vAtP[indices[k]];
          if (!Number.isFinite(v)) return null;
          if (k > 0) {
            const pv = vAtP[indices[k - 1]];
            if (wantBull ? !(pv > v) : !(pv < v)) return null;
          }
        }
      }
    } else if (cond.kind === 'maSlope') {
      const mIdx = resolveMaIdx(cond.maIdx, 0);
      const lb = Math.max(1, Number(cond.lookback) || 1);
      if (i < lb) return null;
      const cur = vAtP[mIdx], past = smas[mIdx][i - lb];
      if (!Number.isFinite(cur) || !Number.isFinite(past)) return null;
      const dir = cond.dir === 'down' ? 'down' : 'up';
      if (dir === 'up' ? !(cur > past) : !(cur < past)) return null;
    } else if (cond.kind === 'maBiasLimit') {
      const mIdx = resolveMaIdx(cond.maIdx, 2);
      const mv = vAtP[mIdx];
      if (!Number.isFinite(mv)) return null;
      const maxPts = Number(cond.maxPts) || 0;
      if (maxPts > 0 && Math.abs(fillP - mv) > maxPts) return null;
    }
  }

  return Math.round(fillP * 100) / 100;
}

function runBacktestEngine(execBars, execSmas, bars60, smas60, cfg) {
  const n = execBars.length;
  const meta = CONTRACT_META[cfg.symbol] || CONTRACT_META.TXF;
  const pointValue = meta.mult * (cfg.lots || 1);
  const costPts = Number(cfg.costPts) || 0;
  const isEntryTouch = (cfg.entryTriggerMode || cfg.triggerMode) === 'touchPrice';
  const isDualMtf = cfg.tfMode === '60m_5m';
  const isDailyExec = cfg.tfMode === '1d';
  const tfMinutesExec = cfg.tfMode === '5m' || cfg.tfMode === '60m_5m' ? 5 : (cfg.tfMode === '15m' ? 15 : (cfg.tfMode === '30m' ? 30 : (cfg.tfMode === '60m' ? 60 : 1440)));
  const isLong = cfg.direction !== 'short';

  const activeEntry = (cfg.entryConditions || []).filter(c => c.enabled !== false);
  const conds60 = isDualMtf ? activeEntry.filter(c => c.tf === '60m') : [];
  const condsExec = isDualMtf ? activeEntry.filter(c => c.tf !== '60m') : activeEntry;

  execBars._prefBody = computePrefixAbsBodies(execBars);
  execBars._absBodies = computeAbsBodies(execBars);
  if (bars60) {
    bars60._prefBody = computePrefixAbsBodies(bars60);
    bars60._absBodies = computeAbsBodies(bars60);
  }

  const activeExit = (cfg.exitConditions || []).filter(c => c.enabled !== false);
  const longCandleExitCond = activeExit.find(c => c.kind === 'longCandleDefense' && !(isDualMtf && c.tf === '60m'));
  const useLongCandleExit = !!longCandleExitCond;
  const trailDefenseOnly = longCandleExitCond?.trailOnly !== false;

  const longCandleExit60Cond = isDualMtf ? activeExit.find(c => c.kind === 'longCandleDefense' && c.tf === '60m') : null;
  const useLongCandle60Exit = !!longCandleExit60Cond;
  const trailDefense60Only = longCandleExit60Cond?.trailOnly !== false;

  // Map each 5m exec bar -> index of LAST CLOSED 60m bar strictly before current 60m bucket,
  // plus the exact containing 60m bar index (execTo60Idx) for dual-timeframe chart plotting
  const closed60IdxFor5m = isDualMtf ? new Int32Array(n) : null;
  const execTo60Idx = isDualMtf ? new Int32Array(n) : null;
  if (isDualMtf && bars60 && bars60.length) {
    let ptr = -1;
    let curPtr = 0;
    for (let i = 0; i < n; i++) {
      const curBucket60 = Math.floor(execBars[i].ts / 3600000) * 3600000;
      while (ptr + 1 < bars60.length && bars60[ptr + 1].ts < curBucket60) ptr++;
      closed60IdxFor5m[i] = ptr;
      while (curPtr + 1 < bars60.length && bars60[curPtr].ts < curBucket60) curPtr++;
      execTo60Idx[i] = curPtr;
    }
  }

  let pos = 0;
  let entryIdx = -1;
  let defenseBarIdx = -1;
  let entry60BucketTs = 0;
  let entry60Bar = null;
  let entry60BarIdx = -1;
  let entryPrice = 0;
  let bestFavorable = 0;
  let worstPrice = 0;
  let tradeMddPts = 0;
  let tradeMaePts = 0;
  let defenseLvl = null;
  let defenseIsHalf = false;
  let defenseLvl60 = null;
  let defense60IsHalf = false;
  let defenseHistory = [];
  let activeSettle = null;
  let pendingEnter = false;
  let pendingSignalBarIdx = -1;
  let curLoopIdx = -1;

  let cumPts = 0, peakPts = 0, maxDdPts = 0;
  let winCount = 0, lossCount = 0, grossWin = 0, grossLoss = 0, totalHold = 0;
  const trades = [];
  const equityCurve = n ? [{ idx: 0, ts: execBars[0].ts, pts: 0, ddPts: 0 }] : [];
  const dailyPnls = [];
  let prevDayMtmEq = 0;

  function recordHeldBarExcursion(bar) {
    if (!bar) return;
    if (pos === 1 && bar.high > bestFavorable) bestFavorable = bar.high;
    if (pos === -1 && bar.low < bestFavorable) bestFavorable = bar.low;
    if (pos === 1 && bar.low < worstPrice) worstPrice = bar.low;
    if (pos === -1 && bar.high > worstPrice) worstPrice = bar.high;
    const barDd = pos === 1 ? Math.max(0, bestFavorable - bar.low) : Math.max(0, bar.high - bestFavorable);
    if (barDd > tradeMddPts) tradeMddPts = barDd;
    const barMae = pos === 1 ? Math.max(0, entryPrice - bar.low) : Math.max(0, bar.high - entryPrice);
    if (barMae > tradeMaePts) tradeMaePts = barMae;
  }

  function closeTrade(exitIdx, exitPrice, reason) {
    if (curLoopIdx >= 0 && exitIdx > curLoopIdx) {
      recordHeldBarExcursion(execBars[curLoopIdx]);
    }
    const exitMae = pos === 1 ? Math.max(0, entryPrice - exitPrice) : Math.max(0, exitPrice - entryPrice);
    if (exitMae > tradeMaePts) tradeMaePts = exitMae;
    const exitDd = pos === 1 ? Math.max(0, bestFavorable - exitPrice) : Math.max(0, exitPrice - bestFavorable);
    if (exitDd > tradeMddPts) tradeMddPts = exitDd;
    const finalPeak = pos === 1 ? Math.max(bestFavorable, exitPrice) : Math.min(bestFavorable, exitPrice);
    const finalTrough = pos === 1 ? Math.min(worstPrice, exitPrice) : Math.max(worstPrice, exitPrice);
    const rawPts = pos === 1 ? (exitPrice - entryPrice) : (entryPrice - exitPrice);
    const netPts = rawPts - costPts;
    const netTwd = netPts * pointValue;
    cumPts += netPts;
    if (cumPts > peakPts) peakPts = cumPts;
    const ddPts = peakPts - cumPts;
    if (ddPts > maxDdPts) maxDdPts = ddPts;

    const holdBars = Math.max(1, exitIdx - entryIdx);
    totalHold += holdBars;
    if (netPts > 0) { winCount++; grossWin += netPts; }
    else { lossCount++; grossLoss += Math.abs(netPts); }

    trades.push({
      id: trades.length + 1,
      side: pos === 1 ? '多' : '空',
      entryIdx,
      exitIdx,
      entryIdx60: isDualMtf && entryIdx >= 0 ? execTo60Idx[entryIdx] : -1,
      exitIdx60: isDualMtf && exitIdx >= 0 ? execTo60Idx[exitIdx] : -1,
      entryTime: `${execBars[entryIdx].dateStr} ${execBars[entryIdx].timeStr}`,
      exitTime: `${execBars[exitIdx].dateStr} ${execBars[exitIdx].timeStr}`,
      entryPrice: Math.round(entryPrice * 100) / 100,
      exitPrice: Math.round(exitPrice * 100) / 100,
      peakPrice: Math.round(finalPeak * 100) / 100,
      troughPrice: Math.round(finalTrough * 100) / 100,
      rawPts: Math.round(rawPts * 100) / 100,
      netPts: Math.round(netPts * 100) / 100,
      netTwd: Math.round(netTwd),
      maePts: Math.round(tradeMaePts * 10) / 10,
      mddPts: Math.round(tradeMddPts * 10) / 10,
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

    pos = 0; entryIdx = -1; defenseBarIdx = -1; entry60BucketTs = 0; entry60Bar = null; entry60BarIdx = -1; entryPrice = 0; bestFavorable = 0; worstPrice = 0; tradeMddPts = 0; tradeMaePts = 0; defenseLvl = null; defenseIsHalf = false; defenseLvl60 = null; defense60IsHalf = false; defenseHistory = []; activeSettle = null;
  }

  function computeCandleDefenseCandidate(bars, barIdx, cond) {
    if (!cond) return null;
    const bar = bars[barIdx];
    const body = bar.close - bar.open;
    const absBody = pos === 1 ? body : -body;
    if (absBody <= 0) return null;

    const mode = cond.sizeMode === 'relative' ? 'mult' : (cond.sizeMode || 'fixed');
    let isHalf = false;
    let minPts = 0.01;
    if (mode === 'pr' || mode === 'mult') {
      const th = resolveRelativeBodyThreshold(bars, barIdx, mode, cond.halfLookback || 20, cond.halfPr ?? 70, cond.halfRelMult);
      const hasHalfCfg = mode === 'pr' ? (cond.halfPr ?? 70) > 0 : (cond.halfRelMult || 0) > 0;
      if (hasHalfCfg && Number.isFinite(th) && absBody >= Math.max(0.01, th)) {
        isHalf = true;
      }
    } else {
      minPts = Math.max(0.01, Number(cond.minBodyPts ?? 35));
      const halfPts = Math.max(0, Number(cond.halfBodyPts ?? 0));
      if (halfPts > 0 && absBody >= halfPts) isHalf = true;
    }
    if (!isHalf && absBody < minPts) return null;
    const lvl = isHalf
      ? Math.round(((bar.high + bar.low) / 2) * 100) / 100
      : (pos === 1 ? bar.low : bar.high);
    return { lvl, isHalf };
  }

  function maybeUpdateDefense60FromBar(idx60) {
    if (!useLongCandle60Exit || !bars60 || idx60 < 0 || idx60 >= bars60.length) return;
    if (bars60[idx60].ts < entry60BucketTs) return;
    const cand = computeCandleDefenseCandidate(bars60, idx60, longCandleExit60Cond);
    if (!cand) return;
    const shouldReplace = !trailDefense60Only || defenseLvl60 === null
      || (pos === 1 ? cand.lvl > defenseLvl60 : cand.lvl < defenseLvl60);
    if (shouldReplace) {
      defenseLvl60 = cand.lvl;
      defense60IsHalf = cand.isHalf;
    }
  }

  function maybeUpdateDefenseFromBar(barIdx) {
    if (!useLongCandleExit || barIdx < 0 || barIdx >= n) return;
    const cand = computeCandleDefenseCandidate(execBars, barIdx, longCandleExitCond);
    if (!cand) return;
    const shouldReplace = !trailDefenseOnly || defenseLvl === null
      || (pos === 1 ? cand.lvl > defenseLvl : cand.lvl < defenseLvl);
    if (shouldReplace && (cand.lvl !== defenseLvl || cand.isHalf !== defenseIsHalf)) {
      defenseLvl = cand.lvl;
      defenseIsHalf = cand.isHalf;
      defenseHistory.push({ idx: barIdx, lvl: defenseLvl });
    }
  }

  function resolveEntryBarDefenseTarget(bars, ebIdx, ec) {
    if (!bars || ebIdx < 0 || ebIdx >= bars.length) return null;
    const eb = bars[ebIdx];
    const prMode = ec.prMode || 'any';
    if (prMode === 'ge' || prMode === 'lt') {
      const pct = Number(ec.prVal ?? 70);
      if (pct > 0) {
        const th = prevBodyQuantile(bars, ebIdx, ec.prLookback || 20, pct);
        if (!Number.isFinite(th)) return null;
        const absBody = Math.abs(eb.close - eb.open);
        const cut = Math.max(0.01, th);
        if (prMode === 'ge' && !(absBody >= cut)) return null;
        if (prMode === 'lt' && !(absBody < cut)) return null;
      }
    }
    const act = ec.defenseAction || 'lowHigh';
    if (act === 'half') {
      return { lvl: Math.round(((eb.high + eb.low) / 2) * 100) / 100, tag: '半' };
    }
    if (act === 'open') {
      return { lvl: eb.open, tag: '開' };
    }
    return { lvl: pos === 1 ? eb.low : eb.high, tag: pos === 1 ? '低' : '高' };
  }

  for (let i = 0; i < n; i++) {
    curLoopIdx = i;
    const b = execBars[i];
    const idx60 = isDualMtf ? closed60IdxFor5m[i] : -1;
    const isNewClosed60 = isDualMtf && idx60 >= 0 && (i === 0 || idx60 !== closed60IdxFor5m[i - 1]);

    if (pos !== 0 && isNewClosed60) {
      if (bars60[idx60].ts === entry60BucketTs) {
        entry60Bar = bars60[idx60];
        entry60BarIdx = idx60;
      }
      maybeUpdateDefense60FromBar(idx60);
    }

    // 1. Execute pending signal from bar i-1 (waitClose) at bar i open
    if (!isEntryTouch && pendingEnter && pos === 0) {
      pos = isLong ? 1 : -1;
      entryIdx = i;
      defenseBarIdx = pendingSignalBarIdx >= 0 ? pendingSignalBarIdx : entryIdx;
      const sig60Idx = (isDualMtf && conds60.length > 0 && pendingSignalBarIdx >= 0) ? closed60IdxFor5m[pendingSignalBarIdx] : -1;
      if (sig60Idx >= 0) {
        entry60Bar = bars60[sig60Idx];
        entry60BarIdx = sig60Idx;
        entry60BucketTs = entry60Bar.ts;
      } else {
        entry60BucketTs = isDualMtf ? Math.floor(b.ts / 3600000) * 3600000 : 0;
        entry60Bar = null;
        entry60BarIdx = -1;
      }
      entryPrice = b.open;
      bestFavorable = b.open;
      worstPrice = b.open;
      tradeMddPts = 0;
      tradeMaePts = 0;
      defenseLvl = null;
      defenseIsHalf = false;
      defenseLvl60 = null;
      defense60IsHalf = false;
      defenseHistory = [];
      activeSettle = resolveContractSettlement(b, isDailyExec);
      if (pendingSignalBarIdx >= 0) maybeUpdateDefenseFromBar(pendingSignalBarIdx);
      pendingEnter = false;
      pendingSignalBarIdx = -1;
    } else {
      pendingEnter = false;
      pendingSignalBarIdx = -1;
    }

    // 2. Manage open position against exitConditions list in chronological phases:
    //    'open' (start of bar: closed 60m waitClose, past-due settle) -> 'intrabar' (touchPrice/stops) -> 'close' (exec waitClose)
    if (pos !== 0) {
      const barPeak = pos === 1 ? Math.max(bestFavorable, b.high) : Math.min(bestFavorable, b.low);
      let exited = false;
      for (let p = 0; p < 3 && !exited; p++) {
        const targetPhase = p === 0 ? 'open' : (p === 1 ? 'intrabar' : 'close');
        for (let e = 0; e < activeExit.length && !exited; e++) {
          const ec = activeExit[e];
          const isEcTouch = (ec.triggerMode || cfg.exitTriggerMode || cfg.triggerMode) === 'touchPrice';
          const use60 = isDualMtf && ec.tf === '60m';
          let ecPhase;
          if (ec.kind === 'stopLoss' || ec.kind === 'takeProfit' || ec.kind === 'trailingStop') {
            ecPhase = 'intrabar';
          } else if (ec.kind === 'monthlySettle') {
            ecPhase = (!isDailyExec && activeSettle && b.ts >= activeSettle.ts) ? 'open' : 'close';
          } else {
            ecPhase = isEcTouch ? 'intrabar' : (use60 ? 'open' : 'close');
          }
          if (ecPhase !== targetPhase) continue;
          const tfTag = use60 ? '[60K]' : '';
          const tBars = use60 ? bars60 : execBars;
          const tSmas = use60 ? smas60 : execSmas;

        if (ec.kind === 'stopLoss') {
          const pts = Number(ec.pts) || 0;
          if (pts > 0) {
            if (pos === 1 && b.low <= entryPrice - pts) {
              closeTrade(i, Math.min(b.open, entryPrice - pts), `固定停損(${pts})`);
              exited = true;
            } else if (pos === -1 && b.high >= entryPrice + pts) {
              closeTrade(i, Math.max(b.open, entryPrice + pts), `固定停損(${pts})`);
              exited = true;
            }
          }
        } else if (ec.kind === 'takeProfit') {
          const pts = Number(ec.pts) || 0;
          if (pts > 0) {
            if (pos === 1 && b.high >= entryPrice + pts) {
              closeTrade(i, Math.max(b.open, entryPrice + pts), `固定停利(${pts})`);
              exited = true;
            } else if (pos === -1 && b.low <= entryPrice - pts) {
              closeTrade(i, Math.min(b.open, entryPrice - pts), `固定停利(${pts})`);
              exited = true;
            }
          }
        } else if (ec.kind === 'trailingStop') {
          const trig = Number(ec.triggerPts) || 0, dist = Number(ec.distPts) || 0;
          if (trig > 0 && dist > 0) {
            if (pos === 1 && (barPeak - entryPrice) >= trig && b.low <= barPeak - dist) {
              bestFavorable = barPeak;
              closeTrade(i, Math.min(b.open, barPeak - dist), '移動停利');
              exited = true;
            } else if (pos === -1 && (entryPrice - barPeak) >= trig && b.high >= barPeak + dist) {
              bestFavorable = barPeak;
              closeTrade(i, Math.max(b.open, barPeak + dist), '移動停利');
              exited = true;
            }
          }
        } else if (ec.kind === 'longCandleDefense') {
          const dLvl = use60 ? defenseLvl60 : defenseLvl;
          const isHalf = use60 ? defense60IsHalf : defenseIsHalf;
          if (dLvl !== null) {
            const longLbl = isHalf ? '長紅半' : '紅低';
            const shortLbl = isHalf ? '長黑半' : '黑高';
            if (isEcTouch) {
              if (pos === 1 && b.low <= dLvl) {
                closeTrade(i, Math.min(b.open, dLvl), `${tfTag}觸破${longLbl}(${dLvl})`);
                exited = true;
              } else if (pos === -1 && b.high >= dLvl) {
                closeTrade(i, Math.max(b.open, dLvl), `${tfTag}觸過${shortLbl}(${dLvl})`);
                exited = true;
              }
            } else if (use60) {
              if (isNewClosed60) {
                const cb = bars60[idx60];
                if (pos === 1 && cb.close < dLvl) {
                  closeTrade(i, b.open, `${tfTag}收破${longLbl}(${dLvl})`);
                  exited = true;
                } else if (pos === -1 && cb.close > dLvl) {
                  closeTrade(i, b.open, `${tfTag}收過${shortLbl}(${dLvl})`);
                  exited = true;
                }
              }
            } else if (i < n - 1) {
              if (pos === 1 && b.close < dLvl) {
                closeTrade(i + 1, execBars[i + 1].open, `收破${longLbl}(${dLvl})`);
                exited = true;
              } else if (pos === -1 && b.close > dLvl) {
                closeTrade(i + 1, execBars[i + 1].open, `收過${shortLbl}(${dLvl})`);
                exited = true;
              }
            }
          }
        } else if (ec.kind === 'breakMa') {
          const mIdx = resolveMaIdx(ec.maIdx, 2);
          const per = SMA_PERIODS[mIdx];
          if (isEcTouch) {
            const tIdx = use60 ? (idx60 + 1) : i;
            const sp = prevSumCloses(tBars, tIdx, per);
            if (Number.isFinite(sp)) {
              const lvl = Math.round((sp / (per - 1)) * 100) / 100;
              if (pos === 1 && b.low <= lvl) {
                closeTrade(i, Math.min(b.open, lvl), `${tfTag}觸破 SMA${per}`);
                exited = true;
              } else if (pos === -1 && b.high >= lvl) {
                closeTrade(i, Math.max(b.open, lvl), `${tfTag}觸過 SMA${per}`);
                exited = true;
              }
            }
          } else if (use60) {
            if (isNewClosed60) {
              const mv = smas60[mIdx][idx60];
              const cb = bars60[idx60];
              if (Number.isFinite(mv)) {
                if (pos === 1 && cb.close < mv) {
                  closeTrade(i, b.open, `${tfTag}收破 SMA${per}`);
                  exited = true;
                } else if (pos === -1 && cb.close > mv) {
                  closeTrade(i, b.open, `${tfTag}收上 SMA${per}`);
                  exited = true;
                }
              }
            }
          } else if (i < n - 1) {
            const mv = execSmas[mIdx][i];
            if (Number.isFinite(mv)) {
              if (pos === 1 && b.close < mv) {
                closeTrade(i + 1, execBars[i + 1].open, `收破 SMA${per}`);
                exited = true;
              } else if (pos === -1 && b.close > mv) {
                closeTrade(i + 1, execBars[i + 1].open, `收上 SMA${per}`);
                exited = true;
              }
            }
          }
        } else if (ec.kind === 'maCrossExit') {
          const f = resolveMaIdx(ec.fastIdx, 0), s = resolveMaIdx(ec.slowIdx, 2);
          if (f !== s) {
            if (isEcTouch) {
              const tIdx = use60 ? (idx60 + 1) : i;
              if (tIdx > 0) {
                const pF = SMA_PERIODS[f], pS = SMA_PERIODS[s];
                const spF = prevSumCloses(tBars, tIdx, pF), spS = prevSumCloses(tBars, tIdx, pS);
                if (Number.isFinite(spF) && Number.isFinite(spS)) {
                  const diffAt = (px) => (spF + px) / pF - (spS + px) / pS;
                  const pCross = Math.round(((pF * spS - pS * spF) / (pS - pF)) * 100) / 100;
                  if (pos === 1) {
                    if (diffAt(b.open) <= 0) {
                      closeTrade(i, b.open, `${tfTag}SMA${pF}觸死叉SMA${pS}`);
                      exited = true;
                    } else if ((pF < pS && diffAt(b.low) <= 0) || (pF > pS && diffAt(b.high) <= 0)) {
                      const fillP = pF < pS ? Math.min(b.open, pCross) : Math.max(b.open, pCross);
                      closeTrade(i, fillP, `${tfTag}SMA${pF}觸死叉SMA${pS}`);
                      exited = true;
                    }
                  } else if (pos === -1) {
                    if (diffAt(b.open) >= 0) {
                      closeTrade(i, b.open, `${tfTag}SMA${pF}觸金叉SMA${pS}`);
                      exited = true;
                    } else if ((pF < pS && diffAt(b.high) >= 0) || (pF > pS && diffAt(b.low) >= 0)) {
                      const fillP = pF < pS ? Math.max(b.open, pCross) : Math.min(b.open, pCross);
                      closeTrade(i, fillP, `${tfTag}SMA${pF}觸金叉SMA${pS}`);
                      exited = true;
                    }
                  }
                }
              }
            } else if (use60) {
              if (isNewClosed60 && idx60 > 0) {
                const cf = smas60[f][idx60], cs = smas60[s][idx60];
                if (Number.isFinite(cf) && Number.isFinite(cs)) {
                  if (pos === 1 && cf < cs) {
                    closeTrade(i, b.open, `${tfTag}SMA${SMA_PERIODS[f]}死叉SMA${SMA_PERIODS[s]}`);
                    exited = true;
                  } else if (pos === -1 && cf > cs) {
                    closeTrade(i, b.open, `${tfTag}SMA${SMA_PERIODS[f]}金叉SMA${SMA_PERIODS[s]}`);
                    exited = true;
                  }
                }
              }
            } else if (i > 0 && i < n - 1) {
              const cf = execSmas[f][i], cs = execSmas[s][i];
              if (Number.isFinite(cf) && Number.isFinite(cs)) {
                if (pos === 1 && cf < cs) {
                  closeTrade(i + 1, execBars[i + 1].open, `SMA${SMA_PERIODS[f]}死叉SMA${SMA_PERIODS[s]}`);
                  exited = true;
                } else if (pos === -1 && cf > cs) {
                  closeTrade(i + 1, execBars[i + 1].open, `SMA${SMA_PERIODS[f]}金叉SMA${SMA_PERIODS[s]}`);
                  exited = true;
                }
              }
            }
          }
        } else if (ec.kind === 'breakExtremeN') {
          const nBars = Math.max(1, Number(ec.barsN) || 3);
          const tIdx = use60 ? (isEcTouch ? idx60 + 1 : idx60) : i;
          if (tIdx >= nBars && (!use60 || isEcTouch || isNewClosed60)) {
            if (pos === 1) {
              let minL = Infinity;
              for (let j = tIdx - nBars; j < tIdx; j++) if (tBars[j].low < minL) minL = tBars[j].low;
              if (isEcTouch && b.low <= minL) {
                closeTrade(i, Math.min(b.open, minL), `${tfTag}觸破前${nBars}低`);
                exited = true;
              } else if (!isEcTouch && use60 && bars60[idx60].close < minL) {
                closeTrade(i, b.open, `${tfTag}收破前${nBars}低`);
                exited = true;
              } else if (!isEcTouch && !use60 && i < n - 1 && b.close < minL) {
                closeTrade(i + 1, execBars[i + 1].open, `收破前${nBars}低`);
                exited = true;
              }
            } else {
              let maxH = -Infinity;
              for (let j = tIdx - nBars; j < tIdx; j++) if (tBars[j].high > maxH) maxH = tBars[j].high;
              if (isEcTouch && b.high >= maxH) {
                closeTrade(i, Math.max(b.open, maxH), `${tfTag}觸過前${nBars}高`);
                exited = true;
              } else if (!isEcTouch && use60 && bars60[idx60].close > maxH) {
                closeTrade(i, b.open, `${tfTag}收過前${nBars}高`);
                exited = true;
              } else if (!isEcTouch && !use60 && i < n - 1 && b.close > maxH) {
                closeTrade(i + 1, execBars[i + 1].open, `收過前${nBars}高`);
                exited = true;
              }
            }
          }
        } else if (ec.kind === 'maSlopeExit') {
          const mIdx = resolveMaIdx(ec.maIdx, 0);
          const per = SMA_PERIODS[mIdx];
          const dir = ec.dir === 'up' ? 'up' : 'down';
          const lb = Math.max(1, Number(ec.lookback) || 1);
          const tIdx = use60 ? (isEcTouch ? idx60 + 1 : idx60) : i;
          if (tIdx >= lb) {
            if (isEcTouch) {
              const past = tSmas[mIdx][tIdx - lb];
              const sp = prevSumCloses(tBars, tIdx, per);
              if (Number.isFinite(past) && Number.isFinite(sp)) {
                const pSlope = per * past - sp;
                if (dir === 'down') {
                  const trigLvl = Math.round((pSlope - 0.01) * 100) / 100;
                  if (b.low <= trigLvl) {
                    closeTrade(i, Math.min(b.open, trigLvl), `${tfTag}SMA${per}觸下彎`);
                    exited = true;
                  }
                } else {
                  const trigLvl = Math.round((pSlope + 0.01) * 100) / 100;
                  if (b.high >= trigLvl) {
                    closeTrade(i, Math.max(b.open, trigLvl), `${tfTag}SMA${per}觸上揚`);
                    exited = true;
                  }
                }
              }
            } else if (use60) {
              if (isNewClosed60) {
                const cur = smas60[mIdx][idx60], past = smas60[mIdx][idx60 - lb];
                if (Number.isFinite(cur) && Number.isFinite(past)) {
                  const hit = dir === 'up' ? cur > past : cur < past;
                  if (hit) {
                    closeTrade(i, b.open, `${tfTag}SMA${per}${dir === 'up' ? '上揚' : '下彎'}`);
                    exited = true;
                  }
                }
              }
            } else if (i < n - 1) {
              const cur = execSmas[mIdx][i], past = execSmas[mIdx][i - lb];
              if (Number.isFinite(cur) && Number.isFinite(past)) {
                const hit = dir === 'up' ? cur > past : cur < past;
                if (hit) {
                  closeTrade(i + 1, execBars[i + 1].open, `SMA${per}${dir === 'up' ? '上揚' : '下彎'}`);
                  exited = true;
                }
              }
            }
          }
        } else if (ec.kind === 'entryBarDefense') {
          if (use60) {
            if (entry60Bar && entry60BarIdx >= 0) {
              const tgt = resolveEntryBarDefenseTarget(bars60, entry60BarIdx, ec);
              if (tgt) {
                const { lvl, tag } = tgt;
                if (isEcTouch) {
                  if (pos === 1 && b.low <= lvl) {
                    closeTrade(i, Math.min(b.open, lvl), `${tfTag}觸破進場K${tag}(${lvl})`);
                    exited = true;
                  } else if (pos === -1 && b.high >= lvl) {
                    closeTrade(i, Math.max(b.open, lvl), `${tfTag}觸過進場K${tag}(${lvl})`);
                    exited = true;
                  }
                } else if (isNewClosed60 && bars60[idx60].ts > entry60BucketTs) {
                  const cb = bars60[idx60];
                  if (pos === 1 && cb.close < lvl) {
                    closeTrade(i, b.open, `${tfTag}收破進場K${tag}(${lvl})`);
                    exited = true;
                  } else if (pos === -1 && cb.close > lvl) {
                    closeTrade(i, b.open, `${tfTag}收過進場K${tag}(${lvl})`);
                    exited = true;
                  }
                }
              }
            }
          } else if (defenseBarIdx >= 0 && i > defenseBarIdx) {
            const tgt = resolveEntryBarDefenseTarget(execBars, defenseBarIdx, ec);
            if (tgt) {
              const { lvl, tag } = tgt;
              if (isEcTouch) {
                if (pos === 1 && b.low <= lvl) {
                  closeTrade(i, Math.min(b.open, lvl), `觸破進場K${tag}(${lvl})`);
                  exited = true;
                } else if (pos === -1 && b.high >= lvl) {
                  closeTrade(i, Math.max(b.open, lvl), `觸過進場K${tag}(${lvl})`);
                  exited = true;
                }
              } else if (i < n - 1) {
                if (pos === 1 && b.close < lvl) {
                  closeTrade(i + 1, execBars[i + 1].open, `收破進場K${tag}(${lvl})`);
                  exited = true;
                } else if (pos === -1 && b.close > lvl) {
                  closeTrade(i + 1, execBars[i + 1].open, `收過進場K${tag}(${lvl})`);
                  exited = true;
                }
              }
            }
          }
        } else if (ec.kind === 'monthlySettle' && activeSettle) {
          if (isDailyExec) {
            if (b.dateStr >= activeSettle.dateStr) {
              closeTrade(i, b.close, `月結算(${activeSettle.dateStr})`);
              exited = true;
            }
            } else {
              const barEndTs = b.ts + tfMinutesExec * 60000;
              if (barEndTs >= activeSettle.ts) {
                const fillP = b.ts >= activeSettle.ts ? b.open : b.close;
                closeTrade(i, fillP, `月結算(${activeSettle.dateStr})`);
                exited = true;
              }
            }
          }
        }
      }

      if (!exited) {
        recordHeldBarExcursion(b);
        maybeUpdateDefenseFromBar(i);
      }
    }

    // 3. Evaluate Entry when flat (must have at least 1 active condition)
    if (pos === 0 && i < n - 1 && activeEntry.length > 0) {
      let ok60 = true;
      if (isDualMtf && conds60.length) {
        const idx60 = closed60IdxFor5m[i];
        if (idx60 < 0) ok60 = false;
        else {
          for (let c = 0; c < conds60.length; c++) {
            if (!evalSingleEntryClose(bars60, smas60, idx60, conds60[c], isLong)) { ok60 = false; break; }
          }
        }
      }

      if (ok60) {
        if (isEntryTouch) {
          const fillP = evalExecEntryIntrabar(execBars, execSmas, i, condsExec, isLong);
          if (fillP !== null) {
            pos = isLong ? 1 : -1;
            entryIdx = i;
            defenseBarIdx = entryIdx;
            const sig60Idx = (isDualMtf && conds60.length > 0) ? closed60IdxFor5m[i] : -1;
            if (sig60Idx >= 0) {
              entry60Bar = bars60[sig60Idx];
              entry60BarIdx = sig60Idx;
              entry60BucketTs = entry60Bar.ts;
            } else {
              entry60BucketTs = isDualMtf ? Math.floor(b.ts / 3600000) * 3600000 : 0;
              entry60Bar = null;
              entry60BarIdx = -1;
            }
            entryPrice = fillP;
            bestFavorable = fillP;
            worstPrice = fillP;
            tradeMddPts = 0;
            tradeMaePts = 0;
            defenseLvl = null;
            defenseIsHalf = false;
            defenseLvl60 = null;
            defense60IsHalf = false;
            defenseHistory = [];
            activeSettle = resolveContractSettlement(b, isDailyExec);
            maybeUpdateDefenseFromBar(i);
          }
        } else {
          let okExec = true;
          for (let c = 0; c < condsExec.length; c++) {
            if (!evalSingleEntryClose(execBars, execSmas, i, condsExec[c], isLong)) { okExec = false; break; }
          }
          if (okExec) {
            pendingEnter = true;
            pendingSignalBarIdx = i;
          }
        }
      }
    }

    // Daily Mark-to-Market PnL for Sharpe Ratio
    if (i < n - 1 && execBars[i].dateStr !== execBars[i + 1].dateStr) {
      const openUnrealized = pos !== 0 ? (pos === 1 ? (b.close - entryPrice) : (entryPrice - b.close)) : 0;
      const mtmEq = cumPts + openUnrealized;
      dailyPnls.push(mtmEq - prevDayMtmEq);
      prevDayMtmEq = mtmEq;
    }
  }

  if (pos !== 0 && n > 0) closeTrade(n - 1, execBars[n - 1].close, '期末平倉');
  if (n > 0) dailyPnls.push(cumPts - prevDayMtmEq);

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
    if (msg.type === 'clearRecentCache') {
      manifestCache = null;
      dailyCache.clear();
      for (const yr of Array.from(yearRawCache.keys())) {
        if (yr >= 2026) yearRawCache.delete(yr);
      }
      self.postMessage({ type: 'cacheCleared' });
      return;
    }
    if (msg.type === 'getBarSlice') {
      const want60 = msg.tf === '60m' && cachedBars60.length > 0;
      const srcBars = want60 ? cachedBars60 : cachedExecBars;
      const srcSmas = want60 ? cachedSmas60 : cachedExecSmas;
      if (!srcBars.length) return;
      const start = Math.max(0, Number(msg.startIdx) || 0);
      const end = Math.min(srcBars.length, Number(msg.endIdx) || srcBars.length);
      self.postMessage({
        type: 'barSlice',
        reqId,
        focusTradeIdx: msg.focusTradeIdx,
        chartData: {
          tf: want60 ? '60m' : 'exec',
          totalBars: srcBars.length,
          offset: start,
          bars: srcBars.slice(start, end),
          maPeriods: SMA_PERIODS,
          smas: srcSmas.map(a => Array.from(a.subarray(start, end))),
        },
      });
      return;
    }

    const cfg = msg.config || {};
    const t0 = performance.now();
    self.postMessage({ type: 'progress', reqId, message: '讀取歷史 K 線資料中…' });

    const sY = Number(cfg.startYear) || 2023;
    const eY = Number(cfg.endYear) || 2026;
    const session = cfg.session || 'all';
    const tfMode = cfg.tfMode || '60m';

    let execBars = [], bars60 = null, smas60 = null;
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
    cachedExecBars = execBars;
    cachedExecSmas = execSmas;
    cachedBars60 = bars60 || [];
    cachedSmas60 = smas60 || [];

    const res = runBacktestEngine(execBars, execSmas, bars60, smas60, cfg);
    const elapsedMs = Math.round(performance.now() - t0);

    // Downsample equityCurve if huge (> 2500 pts) to keep main thread snappy on 22-year 5m backtests
    let eqCurve = res.equityCurve;
    if (eqCurve.length > 2500) {
      const step = eqCurve.length / 2500;
      const sampled = [];
      for (let k = 0; k < 2500; k++) sampled.push(eqCurve[Math.floor(k * step)]);
      sampled.push(eqCurve[eqCurve.length - 1]);
      eqCurve = sampled;
    }

    const CHART_TAIL = 2500;
    const winStart = Math.max(0, execBars.length - CHART_TAIL);

    self.postMessage({
      type: 'backtestResult',
      reqId,
      elapsedMs,
      config: cfg,
      summary: res.summary,
      trades: res.trades,
      equityCurve: eqCurve,
      chartData: {
        tf: 'exec',
        totalBars: execBars.length,
        offset: winStart,
        bars: execBars.slice(winStart),
        maPeriods: SMA_PERIODS,
        smas: execSmas.map(a => Array.from(a.subarray(winStart))),
      },
    });
  } catch (err) {
    self.postMessage({ type: 'error', reqId, error: String(err?.message || err) });
  }
};
