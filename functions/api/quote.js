const HOSTS = ['https://mis.taifex.com.tw', 'https://mis.bq888.taifex.com.tw'];
const SYMBOL_CACHE = new Map();
const SYMBOL_CACHE_TTL_MS = 60 * 1000;

function pickFrontContract(list, cid) {
  const valid = (list || []).filter(
    q => q && q.SymbolID && !q.SymbolID.includes('/') && !q.SymbolID.endsWith('-S')
  );
  const monthly = valid.filter(q => q.SymbolID.startsWith(cid));
  const pool = monthly.length ? monthly : valid;
  return pool.find(q => Number(q.CLastPrice) > 0) || pool[0] || list?.[0] || null;
}

async function postTaifexOnHost(host, path, bodyObj) {
  const res = await fetch(`${host}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8',
      'Origin': host,
      'Referer': `${host}/futures/`,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    },
    body: JSON.stringify(bodyObj)
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return await res.json();
}

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const symbol = (url.searchParams.get('symbol') || 'TXF').toUpperCase();
  const session = (url.searchParams.get('session') || 'auto').toLowerCase();

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };

  if (context.request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  let marketType = '0';
  if (session === 'night') marketType = '1';
  else if (session === 'day') marketType = '0';
  else {
    const twNow = new Date(Date.now() + 8 * 3600 * 1000);
    const hm = twNow.getUTCHours() * 100 + twNow.getUTCMinutes();
    marketType = (hm >= 840 && hm <= 1400) ? '0' : '1';
  }

  const cid = ({ TXF: 'TXF', MXF: 'MXF', TMF: 'TMF' })[symbol] || 'TXF';
  const cacheKey = `${cid}:${marketType}`;
  const listBody = {
    MarketType: marketType,
    SymbolType: 'F',
    KindID: '1',
    CID: cid,
    ExpireMonth: '',
    RowSize: '全部',
    PageNo: '',
    SortColumn: '',
    AscDesc: 'A'
  };

  const errors = [];
  const cached = SYMBOL_CACHE.get(cacheKey);
  const now = Date.now();
  const cachedSym = (cached && cached.expiresAt > now) ? cached.symbolId : null;

  for (const host of HOSTS) {
    try {
      let c = null;

      if (cachedSym) {
        try {
          const detailJson = await postTaifexOnHost(host, '/futures/api/getQuoteDetail', { SymbolID: [cachedSym] });
          const d = detailJson?.RtData?.QuoteList?.[0];
          if (d && (Number(d.CLastPrice) > 0 || Number(d.CBidPrice1) > 0 || Number(d.CAskPrice1) > 0)) {
            c = d;
          }
        } catch (err) {
          SYMBOL_CACHE.delete(cacheKey);
        }
      }

      if (!c) {
        const listJson = await postTaifexOnHost(host, '/futures/api/getQuoteList', listBody);
        const listItem = pickFrontContract(listJson?.RtData?.QuoteList, cid);
        if (!listItem) {
          errors.push(`${host}: empty QuoteList`);
          continue;
        }
        c = listItem;
        if (listItem.SymbolID) {
          SYMBOL_CACHE.set(cacheKey, { symbolId: listItem.SymbolID, expiresAt: now + SYMBOL_CACHE_TTL_MS });
          try {
            const detailJson = await postTaifexOnHost(host, '/futures/api/getQuoteDetail', { SymbolID: [listItem.SymbolID] });
            const d = detailJson?.RtData?.QuoteList?.[0];
            if (d) c = d;
          } catch (err) {
            // Keep listItem fallback (1-level depth) if getQuoteDetail transiently fails
          }
        }
      }

      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      const bids = [1, 2, 3, 4, 5].map(i => ({ price: num(c[`CBidPrice${i}`]), vol: num(c[`CBidSize${i}`]) })).filter(x => x.price > 0);
      const asks = [1, 2, 3, 4, 5].map(i => ({ price: num(c[`CAskPrice${i}`]), vol: num(c[`CAskSize${i}`]) })).filter(x => x.price > 0);

      return new Response(JSON.stringify({
        source: `TAIFEX MIS (${host.replace('https://', '')})`,
        symbol: c.SymbolID || cid,
        name: c.DispCName || symbol,
        marketType,
        price: num(c.CLastPrice),
        refPrice: num(c.CRefPrice),
        open: num(c.COpenPrice),
        high: num(c.CHighPrice),
        low: num(c.CLowPrice),
        volume: num(c.CTotalVolume),
        tickVol: num(c.CSingleVolume) || 1,
        time: c.CTime || '',
        bids,
        asks
      }), { status: 200, headers: corsHeaders });
    } catch (err) {
      errors.push(`${host}: ${String(err)}`);
    }
  }

  return new Response(JSON.stringify({ error: 'TAIFEX blocked Cloudflare IP', details: errors }), { status: 502, headers: corsHeaders });
}
