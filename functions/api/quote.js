// Cloudflare Pages Function: /api/quote
// Proxies Taiwan Futures Exchange (TAIFEX) MIS real-time quote API
// Supports ?symbol=TXF|MXF|TMF & ?session=day|night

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

  // Determine Taiwan session (UTC+8): Day 08:45-13:45 (MarketType "0"), Night 15:00-05:00 (MarketType "1")
  let marketType = '0';
  if (session === 'night') {
    marketType = '1';
  } else if (session === 'day') {
    marketType = '0';
  } else {
    const twNow = new Date(Date.now() + 8 * 3600 * 1000);
    const hm = twNow.getUTCHours() * 100 + twNow.getUTCMinutes();
    marketType = (hm >= 840 && hm <= 1400) ? '0' : '1';
  }

  const cidMap = { TXF: 'TXF', MXF: 'MXF', TMF: 'TMF' };
  const cid = cidMap[symbol] || 'TXF';

  try {
    const res = await fetch('https://mis.taifex.com.tw/futures/api/getQuoteList', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Referer': 'https://mis.taifex.com.tw/futures/',
        'User-Agent': 'Mozilla/5.0'
      },
      body: JSON.stringify({
        MarketType: marketType,
        SymbolType: 'F',
        KindID: '1',
        CID: cid,
        ExpireMonth: '',
        RowSize: '全部',
        PageNo: '',
        SortColumn: '',
        AscDesc: 'A'
      })
    });

    if (!res.ok) {
      return new Response(JSON.stringify({ error: `TAIFEX HTTP ${res.status}` }), { status: 502, headers: corsHeaders });
    }

    const json = await res.json();
    const list = json?.RtData?.QuoteList || [];
    // Pick the active front-month futures contract (excluding spread contracts containing "/")
    const contract = list.find(q => q.SymbolID && !q.SymbolID.includes('/') && Number(q.CLastPrice) > 0) || list[0];

    if (!contract) {
      return new Response(JSON.stringify({ error: 'No quote returned from TAIFEX MIS' }), { status: 404, headers: corsHeaders });
    }

    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };

    const bids = [
      { price: num(contract.CBidPrice1), vol: num(contract.CBidSize1) },
      { price: num(contract.CBidPrice2), vol: num(contract.CBidSize2) },
      { price: num(contract.CBidPrice3), vol: num(contract.CBidSize3) },
      { price: num(contract.CBidPrice4), vol: num(contract.CBidSize4) },
      { price: num(contract.CBidPrice5), vol: num(contract.CBidSize5) }
    ].filter(x => x.price > 0);

    const asks = [
      { price: num(contract.CAskPrice1), vol: num(contract.CAskSize1) },
      { price: num(contract.CAskPrice2), vol: num(contract.CAskSize2) },
      { price: num(contract.CAskPrice3), vol: num(contract.CAskSize3) },
      { price: num(contract.CAskPrice4), vol: num(contract.CAskSize4) },
      { price: num(contract.CAskPrice5), vol: num(contract.CAskSize5) }
    ].filter(x => x.price > 0);

    const payload = {
      source: 'TAIFEX MIS 即時報價',
      symbol: contract.SymbolID || cid,
      name: contract.DispCName || symbol,
      marketType,
      price: num(contract.CLastPrice),
      refPrice: num(contract.CRefPrice),
      open: num(contract.COpenPrice),
      high: num(contract.CHighPrice),
      low: num(contract.CLowPrice),
      volume: num(contract.CTotalVolume),
      tickVol: num(contract.CSingleVolume) || 1,
      time: contract.CTime || '',
      bids,
      asks
    };

    return new Response(JSON.stringify(payload), { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: corsHeaders });
  }
}
