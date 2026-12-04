/**
 * Cloudflare Pages Function: /api/stock-history?symbol=2330&tf=5m|60m|1d
 * 透過 Yahoo Finance Chart API 自動偵測上市(.TW)／上櫃(.TWO)並抓取真實台股歷史 K 線，
 * 成交量自動由「股」換算為「張」(÷1000) 以對齊台股看盤與 TWSE MIS 即時報價口徑。
 */
const SUFFIX_CACHE = new Map();
const TW_OFFSET_MS = 8 * 3600 * 1000;

function normalizeCode(raw) {
  return String(raw || '2330')
    .trim()
    .toUpperCase()
    .replace(/\.(TW|TWO)$/i, '')
    .replace(/[^A-Z0-9]/g, '') || '2330';
}

function roundPrice(n) {
  return Math.round(Number(n) * 100) / 100;
}

function formatDateTW(tsMs) {
  const d = new Date(tsMs + TW_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function fetchYahooChart(code, range, interval) {
  const cached = SUFFIX_CACHE.get(code);
  const suffixes = cached ? [cached, cached === 'TW' ? 'TWO' : 'TW'] : ['TW', 'TWO'];
  for (const suffix of suffixes) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${code}.${suffix}?range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (!res.ok) continue;
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    if (result && Array.isArray(result.timestamp) && result.timestamp.length > 0) {
      SUFFIX_CACHE.set(code, suffix);
      return { result, suffix };
    }
  }
  return null;
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const code = normalizeCode(url.searchParams.get('symbol'));
  const tf = (url.searchParams.get('tf') || '1d').toLowerCase();

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': tf === '1d' ? 'public, max-age=1800' : 'public, max-age=60'
  };

  const configMap = {
    '5m': { range: '60d', interval: '5m' },
    '60m': { range: '2y', interval: '60m' },
    '1d': { range: '10y', interval: '1d' }
  };
  const cfg = configMap[tf] || configMap['1d'];

  try {
    const data = await fetchYahooChart(code, cfg.range, cfg.interval);
    if (!data) {
      return new Response(JSON.stringify({ error: `查無台股代號 ${code} 歷史資料` }), { status: 404, headers: corsHeaders });
    }

    const { result, suffix } = data;
    const meta = result.meta || {};
    const timestamps = result.timestamp || [];
    const quote = result.indicators?.quote?.[0] || {};
    const opens = quote.open || [];
    const highs = quote.high || [];
    const lows = quote.low || [];
    const closes = quote.close || [];
    const volumes = quote.volume || [];

    if (tf === '1d') {
      const dailyMap = new Map();
      for (let i = 0; i < timestamps.length; i++) {
        const o = Number(opens[i]);
        const h = Number(highs[i]);
        const l = Number(lows[i]);
        const c = Number(closes[i]);
        if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
        const dStr = formatDateTW(timestamps[i] * 1000);
        const vLots = Number.isFinite(Number(volumes[i])) ? Math.max(0, Math.round(Number(volumes[i]) / 1000)) : 0;
        dailyMap.set(dStr, {
          d: dStr,
          o: roundPrice(o),
          h: roundPrice(h),
          l: roundPrice(l),
          c: roundPrice(c),
          v: vLots
        });
      }
      const daily = Array.from(dailyMap.values()).sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
      return new Response(JSON.stringify({
        source: 'Yahoo Finance',
        symbol: code,
        exchange: suffix === 'TWO' ? '上櫃' : '上市',
        name: meta.shortName || meta.longName || code,
        tf: '1d',
        count: daily.length,
        daily
      }), { status: 200, headers: corsHeaders });
    }

    const bucketStep = tf === '60m' ? 60 : 5;
    const barMap = new Map();
    for (let i = 0; i < timestamps.length; i++) {
      const o = Number(opens[i]);
      const h = Number(highs[i]);
      const l = Number(lows[i]);
      const c = Number(closes[i]);
      if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;

      const tsMs = timestamps[i] * 1000;
      const tw = new Date(tsMs + TW_OFFSET_MS);
      const hh = tw.getUTCHours();
      const mm = tw.getUTCMinutes();
      let epochMin = Math.floor(timestamps[i] / 60);
      // 13:30 收盤搓合點併入最後一根 5m (13:25) / 60m (13:00) K 棒
      if (hh === 13 && mm === 30) {
        epochMin -= (tf === '60m' ? 30 : 5);
      }
      const bucketMin = Math.floor(epochMin / bucketStep) * bucketStep;
      const vLots = Number.isFinite(Number(volumes[i])) ? Math.max(0, Math.round(Number(volumes[i]) / 1000)) : 0;

      const cur = barMap.get(bucketMin);
      if (!cur) {
        barMap.set(bucketMin, [bucketMin, roundPrice(o), roundPrice(h), roundPrice(l), roundPrice(c), vLots]);
      } else {
        if (h > cur[2]) cur[2] = roundPrice(h);
        if (l < cur[3]) cur[3] = roundPrice(l);
        cur[4] = roundPrice(c);
        cur[5] += vLots;
      }
    }

    const bars = Array.from(barMap.values()).sort((a, b) => a[0] - b[0]);
    return new Response(JSON.stringify({
      source: 'Yahoo Finance',
      symbol: code,
      exchange: suffix === 'TWO' ? '上櫃' : '上市',
      name: meta.shortName || meta.longName || code,
      tf,
      count: bars.length,
      bars
    }), { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: 'Stock history fetch failed', detail: String(err) }), { status: 502, headers: corsHeaders });
  }
}
