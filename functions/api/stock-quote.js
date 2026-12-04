/**
 * Cloudflare Pages Function: /api/stock-quote?symbol=2330
 * 透過 TWSE MIS API (上市 tse / 上櫃 otc) 取得台股即時成交價、開高低、累計張數與五檔委買賣，
 * 若 MIS 暫無回應或盤後缺值則自動降級使用 Yahoo Finance 報價。
 */
const SUFFIX_CACHE = new Map();

function normalizeCode(raw) {
  return String(raw || '2330')
    .trim()
    .toUpperCase()
    .replace(/\.(TW|TWO)$/i, '')
    .replace(/[^A-Z0-9]/g, '') || '2330';
}

function parseMisLevels(priceStr, sizeStr) {
  const prices = String(priceStr || '').split('_');
  const sizes = String(sizeStr || '').split('_');
  const out = [];
  for (let i = 0; i < Math.min(5, prices.length); i++) {
    const p = Number(prices[i]);
    const v = Number(sizes[i]);
    if (Number.isFinite(p) && p > 0) {
      out.push({
        price: Math.round(p * 100) / 100,
        vol: Number.isFinite(v) && v >= 0 ? Math.round(v) : 0
      });
    }
  }
  return out;
}

async function fetchYahooFallback(code) {
  const cachedSuffix = SUFFIX_CACHE.get(code);
  const suffixes = cachedSuffix ? [cachedSuffix, cachedSuffix === 'TW' ? 'TWO' : 'TW'] : ['TW', 'TWO'];
  for (const suffix of suffixes) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${code}.${suffix}?range=5d&interval=1d`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (!res.ok) continue;
    const json = await res.json();
    const meta = json?.chart?.result?.[0]?.meta;
    if (!meta || !Number.isFinite(Number(meta.regularMarketPrice))) continue;
    SUFFIX_CACHE.set(code, suffix);
    const round2 = (n) => Math.round(Number(n) * 100) / 100;
    const price = round2(meta.regularMarketPrice);
    const refPrice = round2(meta.chartPreviousClose || meta.previousClose || price);
    return {
      source: 'Yahoo Finance',
      symbol: code,
      name: meta.shortName || meta.longName || code,
      exchange: suffix === 'TWO' ? '上櫃' : '上市',
      price,
      refPrice,
      open: Number.isFinite(Number(meta.regularMarketOpen)) ? round2(meta.regularMarketOpen) : price,
      high: Number.isFinite(Number(meta.regularMarketDayHigh)) ? round2(meta.regularMarketDayHigh) : price,
      low: Number.isFinite(Number(meta.regularMarketDayLow)) ? round2(meta.regularMarketDayLow) : price,
      volume: Number.isFinite(Number(meta.regularMarketVolume)) ? Math.round(Number(meta.regularMarketVolume) / 1000) : 0,
      tickVol: 1,
      time: '133000',
      bids: [],
      asks: []
    };
  }
  return null;
}

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const code = normalizeCode(url.searchParams.get('symbol'));

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };

  if (context.request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    let list = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const misUrl = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_${code}.tw|otc_${code}.tw&json=1&delay=0&_=${Date.now()}`;
      const res = await fetch(misUrl, {
        headers: {
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8',
          'Referer': 'https://mis.twse.com.tw/stock/fibest.jsp',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }
      });
      if (res.ok) {
        const json = await res.json();
        list = json?.msgArray || [];
        if (list.length > 0) break;
      }
      if (attempt === 0) await new Promise(r => setTimeout(r, 150));
    }

    const item = list.find(q => q && String(q.c || '').toUpperCase() === code && q.n) || list.find(q => q && q.n);
    if (item) {
      const bids = parseMisLevels(item.b, item.g);
      const asks = parseMisLevels(item.a, item.f);
      const round2 = (n) => Math.round(Number(n) * 100) / 100;
      const numOrNull = (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? round2(n) : null;
      };

      const refPrice = numOrNull(item.y) || bids[0]?.price || asks[0]?.price || 0;
      const lastTrade = numOrNull(item.z) || numOrNull(item.trade?.z) || numOrNull(item.pz) || bids[0]?.price || asks[0]?.price || refPrice;
      const singleVol = numOrNull(item.tv) || numOrNull(item.trade?.v);
      const quoteTime = item.trade?.t || item.t || '';
      if (lastTrade > 0) {
        return new Response(JSON.stringify({
          source: 'TWSE MIS',
          symbol: String(item.c || code).toUpperCase(),
          name: item.n || code,
          exchange: item.ex === 'otc' ? '上櫃' : '上市',
          price: lastTrade,
          refPrice: refPrice || lastTrade,
          open: numOrNull(item.o) || lastTrade,
          high: numOrNull(item.h) || lastTrade,
          low: numOrNull(item.l) || lastTrade,
          volume: Number.isFinite(Number(item.v)) ? Math.round(Number(item.v)) : 0,
          tickVol: singleVol ? Math.round(singleVol) : 1,
          time: quoteTime,
          bids,
          asks
        }), { status: 200, headers: corsHeaders });
      }
    }
  } catch (err) {
    // Fall through to Yahoo fallback
  }

  try {
    const yahoo = await fetchYahooFallback(code);
    if (yahoo) {
      return new Response(JSON.stringify(yahoo), { status: 200, headers: corsHeaders });
    }
  } catch (err) {
    return new Response(JSON.stringify({ error: 'Stock quote lookup failed', detail: String(err) }), { status: 502, headers: corsHeaders });
  }

  return new Response(JSON.stringify({ error: `查無股票代號 ${code}` }), { status: 404, headers: corsHeaders });
}
