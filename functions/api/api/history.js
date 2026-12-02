/**
 * Cloudflare Pages Function: /api/history
 * 抓取過去 6 年臺灣期貨交易所真實歷史日 K（透過 FinMind TaiwanFuturesDaily 公開資料集）
 * 支援 TXF (TX 大台)、MXF (MTX 小台)、TMF (TMF 微台)
 * 自動過濾價差合約並依每日最大成交量挑選近月主力連續合約，供前端做 5 年以上日／週／月線回測。
 */
export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const symbolParam = (url.searchParams.get('symbol') || 'TXF').toUpperCase();
  const years = Math.max(1, Math.min(10, parseInt(url.searchParams.get('years') || '6', 10) || 6));

  const mapId = {
    TXF: 'TX',
    TX: 'TX',
    MXF: 'MTX',
    MTX: 'MTX',
    TMF: 'TMF'
  };
  const dataId = mapId[symbolParam] || 'TX';

  const now = new Date();
  const startYear = now.getUTCFullYear() - years;
  const startMonth = String(now.getUTCMonth() + 1).padStart(2, '0');
  const startDate = `${startYear}-${startMonth}-01`;

  const apiUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanFuturesDaily&data_id=${encodeURIComponent(dataId)}&start_date=${startDate}`;

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=1800'
  };

  try {
    const resp = await fetch(apiUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TXF-Live-Workbench/1.0)',
        'Accept': 'application/json'
      }
    });
    if (!resp.ok) {
      return new Response(JSON.stringify({ error: `FinMind HTTP ${resp.status}` }), {
        status: 502,
        headers: corsHeaders
      });
    }
    const payload = await resp.json();
    const rows = Array.isArray(payload.data) ? payload.data : [];
    if (!rows.length) {
      return new Response(JSON.stringify({ error: 'FinMind 回傳空資料', msg: payload.msg || '' }), {
        status: 502,
        headers: corsHeaders
      });
    }

    // 每日依最大成交量挑選單式近月主力合約（優先日盤 position，排除價差合約如 202606/202607）
    const byDate = new Map();
    for (const r of rows) {
      if (!r || !r.date) continue;
      const cd = String(r.contract_date || '');
      if (cd.includes('/')) continue; // 排除跨月價差單
      const open = Number(r.open);
      const high = Number(r.max);
      const low = Number(r.min);
      const close = Number(r.close);
      const vol = Number(r.volume || 0);
      if (!(open > 0 && high > 0 && low > 0 && close > 0 && vol > 0)) continue;

      const isDay = r.trading_session === 'position';
      const existing = byDate.get(r.date);
      if (!existing) {
        byDate.set(r.date, { d: r.date, o: open, h: high, l: low, c: close, v: vol, isDay });
      } else {
        // 優先日盤；同盤別取成交量最大者（自動處理結算換月）
        if ((isDay && !existing.isDay) || (isDay === existing.isDay && vol > existing.v)) {
          byDate.set(r.date, { d: r.date, o: open, h: high, l: low, c: close, v: vol, isDay });
        }
      }
    }

    const daily = Array.from(byDate.values())
      .sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0))
      .map(({ d, o, h, l, c, v }) => ({ d, o, h, l, c, v }));

    return new Response(JSON.stringify({
      source: 'FinMind TaiwanFuturesDaily (TAIFEX)',
      symbol: symbolParam,
      dataId,
      count: daily.length,
      startDate: daily.length ? daily[0].d : startDate,
      endDate: daily.length ? daily[daily.length - 1].d : '',
      daily
    }), { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: corsHeaders
    });
  }
}
