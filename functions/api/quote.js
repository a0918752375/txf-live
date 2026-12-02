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
  const body = JSON.stringify({
    MarketType: marketType,
    SymbolType: 'F',
    KindID: '1',
    CID: cid,
    ExpireMonth: '',
    RowSize: '全部',
    PageNo: '',
    SortColumn: '',
    AscDesc: 'A'
  });

  const hosts = ['https://mis.taifex.com.tw', 'https://mis.bq888.taifex.com.tw'];
  const errors = [];

  for (const host of hosts) {
    try {
      const res = await fetch(`${host}/futures/api/getQuoteList`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8',
          'Origin': host,
          'Referer': `${host}/futures/`,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        },
        body
      });

      if (!res.ok) {
        errors.push(`${host}: HTTP ${res.status}`);
        continue;
      }

      const json = await res.json();
      const list = json?.RtData?.QuoteList || [];
      const futures = list.filter(q => q.SymbolID && !q.SymbolID.includes('/') && !q.SymbolID.endsWith('-S'));
      const c = futures.find(q => Number(q.CLastPrice) > 0) || futures[0] || list[0];
      if (!c) {
        errors.push(`${host}: empty QuoteList`);
        continue;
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
