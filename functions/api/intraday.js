/**
 * Cloudflare Pages Function: /api/intraday
 * 透過期交所 MIS API (getQuoteList + getChartData1M) 取得當盤（日盤＋夜盤）真實 1 分鐘成交明細，
 * 聚合為 5 分 K（開棒時間 epochMin），供前端無縫接續歷史靜態檔與即時報價。
 */
const HOSTS = ['https://mis.taifex.com.tw', 'https://mis.bq888.taifex.com.tw'];
const TW_OFFSET_MIN = 8 * 60;

async function postTaifex(path, bodyObj) {
  const body = JSON.stringify(bodyObj);
  for (const host of HOSTS) {
    try {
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
        body
      });
      if (!res.ok) continue;
      return await res.json();
    } catch (e) {}
  }
  return null;
}

function parseChart1MTo5M(rtData, marketType) {
  const ticks = rtData?.Ticks;
  if (!Array.isArray(ticks) || !ticks.length) return [];

  const cdate = String(rtData?.Quote?.CDate || '');
  if (!/^\d{8}$/.test(cdate)) return [];
  const y = parseInt(cdate.slice(0, 4), 10);
  const m = parseInt(cdate.slice(4, 6), 10);
  const d = parseInt(cdate.slice(6, 8), 10);

  const sessions = rtData?.Info?.Sessions;
  const isNight = marketType === '1' || (Array.isArray(sessions) && sessions[0]?.Start === '1500');

  const map = new Map();
  for (const row of ticks) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const tStr = String(row[0] || '').padStart(6, '0');
    const hh = parseInt(tStr.slice(0, 2), 10);
    const mm = parseInt(tStr.slice(2, 4), 10);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue;

    const o = Math.round(Number(row[1]));
    const h = Math.round(Number(row[2]));
    const l = Math.round(Number(row[3]));
    const c = Math.round(Number(row[4]));
    const v = Math.max(0, Math.round(Number(row[5]) || 0));
    if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;

    // 1m T 是結束時間 (如 150100 代表 15:00~15:01, 046000/050000 代表 04:59~05:00)
    const openTotalMin = hh * 60 + mm - 1;
    const dayOffset = (isNight && openTotalMin < 15 * 60) ? 1 : 0;
    const epochMin = Math.floor(Date.UTC(y, m - 1, d + dayOffset, 0, openTotalMin) / 60000) - TW_OFFSET_MIN;
    const bucketMin = Math.floor(epochMin / 5) * 5;

    const cur = map.get(bucketMin);
    if (!cur) {
      map.set(bucketMin, [bucketMin, o, h, l, c, v]);
    } else {
      if (h > cur[2]) cur[2] = h;
      if (l < cur[3]) cur[3] = l;
      cur[4] = c;
      cur[5] += v;
    }
  }
  return Array.from(map.values()).sort((a, b) => a[0] - b[0]);
}

async function findFrontSymbol(cid, marketType) {
  const json = await postTaifex('/futures/api/getQuoteList', {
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
  const list = json?.RtData?.QuoteList || [];
  const valid = list.filter(
    q => q && q.SymbolID && !q.SymbolID.includes('/') && !q.SymbolID.endsWith('-S')
  );
  const monthly = valid.filter(q => q.SymbolID.startsWith(cid));
  const pool = monthly.length ? monthly : valid;
  const active = pool.find(q => Number(q.CLastPrice) > 0) || pool[0];
  return active ? active.SymbolID : null;
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const symbol = (url.searchParams.get('symbol') || 'TXF').toUpperCase();
  const cid = ({ TXF: 'TXF', MXF: 'MXF', TMF: 'TMF' })[symbol] || 'TXF';

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=15'
  };

  try {
    const [daySym, nightSym] = await Promise.all([
      findFrontSymbol(cid, '0'),
      findFrontSymbol(cid, '1')
    ]);

    const requests = [];
    if (daySym) requests.push(postTaifex('/futures/api/getChartData1M', { SymbolID: daySym }).then(j => ({ j, mt: '0' })));
    if (nightSym) requests.push(postTaifex('/futures/api/getChartData1M', { SymbolID: nightSym }).then(j => ({ j, mt: '1' })));

    const results = await Promise.all(requests);
    const merged = new Map();
    for (const { j, mt } of results) {
      if (!j || !j.RtData) continue;
      const bars = parseChart1MTo5M(j.RtData, mt);
      for (const b of bars) {
        merged.set(b[0], b);
      }
    }

    const bars = Array.from(merged.values()).sort((a, b) => a[0] - b[0]);
    return new Response(JSON.stringify({
      source: 'TAIFEX MIS getChartData1M',
      symbol,
      daySym,
      nightSym,
      count: bars.length,
      bars
    }), { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: corsHeaders });
  }
}
