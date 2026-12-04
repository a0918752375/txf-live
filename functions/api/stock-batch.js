/**
 * Cloudflare Pages Function: /api/stock-batch?ex_ch=tse_2330.tw|otc_8069.tw...
 * 批次向證交所 TWSE MIS API 查詢多檔上市／上櫃股票即時報價，供「族群報價看板」一次更新整組族群行情。
 */
const VALID_CH_RE = /^(tse|otc)_[A-Z0-9]{2,8}\.tw$/i;

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function firstLevel(str) {
  const first = String(str || '').split('_')[0];
  const n = Number(first);
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
}

async function fetchMisChunk(channels) {
  const exCh = channels.join('|');
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0&_=${Date.now()}`;
    const res = await fetch(url, {
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8',
        'Referer': 'https://mis.twse.com.tw/stock/fibest.jsp',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
      }
    });
    if (res.ok) {
      const json = await res.json();
      const arr = Array.isArray(json?.msgArray) ? json.msgArray : [];
      if (arr.length > 0) return arr;
    }
    if (attempt === 0) await new Promise(r => setTimeout(r, 150));
  }
  return [];
}

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const rawExCh = url.searchParams.get('ex_ch') || '';
  const rawSymbols = url.searchParams.get('symbols') || '';

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };

  if (context.request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  let channels = [];
  if (rawExCh) {
    channels = rawExCh
      .split('|')
      .map(s => s.trim())
      .filter(s => VALID_CH_RE.test(s));
  } else if (rawSymbols) {
    const syms = rawSymbols
      .split(',')
      .map(s => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, ''))
      .filter(s => s.length >= 2 && s.length <= 8)
      .slice(0, 40);
    syms.forEach(s => {
      channels.push(`tse_${s}.tw`, `otc_${s}.tw`);
    });
  }

  // Cap at 120 channels (~3 TWSE requests) per call
  channels = Array.from(new Set(channels)).slice(0, 120);
  if (!channels.length) {
    return new Response(JSON.stringify({ source: 'TWSE MIS', count: 0, quotes: {} }), { status: 200, headers: corsHeaders });
  }

  const chunks = [];
  for (let i = 0; i < channels.length; i += 40) {
    chunks.push(channels.slice(i, i + 40));
  }

  try {
    const results = await Promise.all(chunks.map(ch => fetchMisChunk(ch).catch(() => [])));
    const quotes = {};

    for (const list of results) {
      for (const item of list) {
        if (!item || !item.c || !item.n) continue;
        const code = String(item.c).trim().toUpperCase();
        const bid1 = firstLevel(item.b);
        const ask1 = firstLevel(item.a);
        const refPrice = numOrNull(item.y) || bid1 || ask1 || 0;
        const price = numOrNull(item.z) || numOrNull(item.trade?.z) || numOrNull(item.pz) || bid1 || ask1 || refPrice;
        if (!(price > 0)) continue;

        const chg = refPrice > 0 ? round2(price - refPrice) : 0;
        const chgPct = refPrice > 0 ? Math.round((chg / refPrice) * 10000) / 100 : 0;

        quotes[code] = {
          code,
          name: item.n,
          exchange: item.ex === 'otc' ? '上櫃' : '上市',
          price,
          refPrice: refPrice || price,
          chg,
          chgPct,
          open: numOrNull(item.o) || price,
          high: numOrNull(item.h) || price,
          low: numOrNull(item.l) || price,
          volume: Number.isFinite(Number(item.v)) ? Math.round(Number(item.v)) : 0,
          bid1,
          ask1,
          time: item.t || ''
        };
      }
    }

    return new Response(JSON.stringify({
      source: 'TWSE MIS',
      count: Object.keys(quotes).length,
      quotes
    }), { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: 'Batch quote fetch failed', detail: String(err) }), { status: 502, headers: corsHeaders });
  }
}
