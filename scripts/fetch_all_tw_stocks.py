"""
Batch downloader for all TWSE (上市) and TPEx (上櫃) stocks & ETFs.
Stores:
  - Stock metadata + official Taiwan industry/sector classification (`stocks` table)
  - Daily historical OHLCV from 2000-01-01 (raw + dividend-adjusted close) (`daily_prices` table)
  - Sector summary JSON (`stock_db/sectors_summary.json`) for building group quote boards

Modes:
  python fetch_all_tw_stocks.py --mode full       # Fetch directory + 2000~today Yahoo daily history (resumable)
  python fetch_all_tw_stocks.py --mode daily      # Fast 2-sec daily update via TWSE/TPEx OpenAPI
  python fetch_all_tw_stocks.py --export-csv      # Also export per-stock CSV files into stock_db/csv/
"""

import argparse
import concurrent.futures
import csv
import json
import os
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

TZ = timezone(timedelta(hours=8))
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_DIR = os.path.join(BASE_DIR, "stock_db")
DB_PATH = os.path.join(DB_DIR, "tw_stocks.db")
SUMMARY_PATH = os.path.join(DB_DIR, "sectors_summary.json")
CSV_DIR = os.path.join(DB_DIR, "csv")

INDUSTRY_MAP = {
    "01": "水泥工業",
    "02": "食品工業",
    "03": "塑膠工業",
    "04": "紡織纖維",
    "05": "電機機械",
    "06": "電器電纜",
    "07": "化學生技醫療",
    "08": "玻璃陶瓷",
    "09": "造紙工業",
    "10": "鋼鐵工業",
    "11": "橡膠工業",
    "12": "汽車工業",
    "13": "電子工業",
    "14": "建材營造",
    "15": "航運業",
    "16": "觀光餐旅",
    "17": "金融保險",
    "18": "貿易百貨",
    "19": "綜合",
    "20": "其他",
    "21": "化學工業",
    "22": "生技醫療業",
    "23": "油電燃氣業",
    "24": "半導體業",
    "25": "電腦及週邊設備業",
    "26": "光電業",
    "27": "通信網路業",
    "28": "電子零組件業",
    "29": "電子通路業",
    "30": "資訊服務業",
    "31": "其他電子業",
    "32": "文化創意業",
    "33": "農業科技業",
    "34": "電子商務",
    "35": "綠能環保",
    "36": "數位雲端",
    "37": "運動休閒",
    "38": "居家生活",
    "91": "存託憑證",
    "ETF": "ETF/ETN",
}


def fetch_json(url, timeout=25):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def parse_roc_date(roc_str):
    s = str(roc_str or "").strip()
    if len(s) == 7 and s.isdigit():
        y = int(s[:3]) + 1911
        return f"{y}-{s[3:5]}-{s[5:7]}"
    return ""


def parse_num(val):
    if val is None:
        return None
    s = str(val).replace(",", "").strip()
    if not s or s in ("--", "---", "-"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def init_db(conn):
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS stocks (
            code TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            exchange TEXT NOT NULL,
            yahoo_symbol TEXT NOT NULL,
            industry_code TEXT,
            industry_name TEXT,
            last_date TEXT,
            last_close REAL,
            bar_count INTEGER DEFAULT 0,
            updated_at TEXT
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS daily_prices (
            code TEXT NOT NULL,
            date TEXT NOT NULL,
            open REAL NOT NULL,
            high REAL NOT NULL,
            low REAL NOT NULL,
            close REAL NOT NULL,
            adj_close REAL,
            volume INTEGER NOT NULL,
            PRIMARY KEY (code, date)
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_daily_date ON daily_prices(date);")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_stocks_ind ON stocks(industry_name);")
    conn.commit()


def fetch_full_directory():
    print("正在抓取上市／上櫃全市場股名與產業族群清單...", flush=True)
    twse_quotes = fetch_json("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL")
    tpex_quotes = fetch_json("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes")
    twse_info = fetch_json("https://openapi.twse.com.tw/v1/opendata/t187ap03_L")
    tpex_info = fetch_json("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O")

    twse_ind = {
        str(r.get("公司代號", "")).strip(): str(r.get("產業別", "")).strip().zfill(2)
        for r in twse_info
        if r.get("公司代號")
    }
    tpex_ind = {
        str(r.get("SecuritiesCompanyCode", "")).strip(): str(r.get("SecuritiesIndustryCode", "")).strip().zfill(2)
        for r in tpex_info
        if r.get("SecuritiesCompanyCode")
    }

    records = []
    daily_snapshots = []

    for r in twse_quotes:
        code = str(r.get("Code", "")).strip().upper()
        name = str(r.get("Name", "")).strip()
        if not code or not name:
            continue
        ind_code = twse_ind.get(code, "")
        if not ind_code and code.startswith("00"):
            ind_code = "ETF"
        elif not ind_code and code.startswith("91"):
            ind_code = "91"
        elif not ind_code:
            ind_code = "20"
        ind_name = INDUSTRY_MAP.get(ind_code, f"產業{ind_code}")
        records.append((code, name, "上市", f"{code}.TW", ind_code, ind_name))

        d_str = parse_roc_date(r.get("Date"))
        o, h, l, c = parse_num(r.get("OpeningPrice")), parse_num(r.get("HighestPrice")), parse_num(r.get("LowestPrice")), parse_num(r.get("ClosingPrice"))
        v = parse_num(r.get("TradeVolume"))
        if d_str and o and h and l and c and o > 0 and c > 0:
            daily_snapshots.append((code, d_str, round(o, 2), round(h, 2), round(l, 2), round(c, 2), round(c, 2), max(0, int(round((v or 0) / 1000)))))

    seen_codes = {rec[0] for rec in records}
    for r in tpex_quotes:
        code = str(r.get("SecuritiesCompanyCode", "")).strip().upper()
        name = str(r.get("CompanyName", "")).strip()
        if not code or not name or code in seen_codes:
            continue
        ind_code = tpex_ind.get(code, "")
        if not ind_code and code.startswith("00"):
            ind_code = "ETF"
        elif not ind_code:
            ind_code = "20"
        ind_name = INDUSTRY_MAP.get(ind_code, f"產業{ind_code}")
        records.append((code, name, "上櫃", f"{code}.TWO", ind_code, ind_name))

        d_str = parse_roc_date(r.get("Date"))
        o, h, l, c = parse_num(r.get("Open")), parse_num(r.get("High")), parse_num(r.get("Low")), parse_num(r.get("Close"))
        v = parse_num(r.get("TradingShares"))
        if d_str and o and h and l and c and o > 0 and c > 0:
            daily_snapshots.append((code, d_str, round(o, 2), round(h, 2), round(l, 2), round(c, 2), round(c, 2), max(0, int(round((v or 0) / 1000)))))

    print(f"清單抓取完成：共 {len(records)} 檔（今日日K快照 {len(daily_snapshots)} 筆）", flush=True)
    return records, daily_snapshots


def fetch_yahoo_daily(yahoo_symbol, period1=946684800):
    now_ts = int(time.time()) + 86400
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{yahoo_symbol}?period1={period1}&period2={now_ts}&interval=1d"
    for attempt in range(3):
        try:
            data = fetch_json(url, timeout=20)
            res = data.get("chart", {}).get("result", [None])[0]
            if not res:
                return []
            ts_list = res.get("timestamp") or []
            q = (res.get("indicators", {}).get("quote") or [{}])[0]
            adj_list = (res.get("indicators", {}).get("adjclose") or [{}])[0].get("adjclose") or []
            opens = q.get("open") or []
            highs = q.get("high") or []
            lows = q.get("low") or []
            closes = q.get("close") or []
            vols = q.get("volume") or []

            rows = {}
            for i, ts in enumerate(ts_list):
                o, h, l, c = opens[i], highs[i], lows[i], closes[i]
                if o is None or h is None or l is None or c is None:
                    continue
                if o <= 0 or h <= 0 or l <= 0 or c <= 0:
                    continue
                d_str = datetime.fromtimestamp(ts, tz=TZ).strftime("%Y-%m-%d")
                adj = adj_list[i] if i < len(adj_list) and adj_list[i] is not None else c
                v_shares = vols[i] if i < len(vols) and vols[i] is not None else 0
                v_lots = max(0, int(round(v_shares / 1000.0)))
                rows[d_str] = (
                    d_str,
                    round(float(o), 2),
                    round(float(h), 2),
                    round(float(l), 2),
                    round(float(c), 2),
                    round(float(adj), 2),
                    v_lots,
                )
            return [rows[k] for k in sorted(rows.keys())]
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return []
            if e.code == 429:
                time.sleep(1.5 * (attempt + 1))
            else:
                time.sleep(0.4)
        except Exception:
            time.sleep(0.5 * (attempt + 1))
    return []


def sync_metadata_and_daily(conn, records, snapshots):
    now_iso = datetime.now(tz=TZ).strftime("%Y-%m-%d %H:%M:%S")
    conn.executemany(
        """
        INSERT INTO stocks (code, name, exchange, yahoo_symbol, industry_code, industry_name, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code) DO UPDATE SET
            name=excluded.name,
            exchange=excluded.exchange,
            yahoo_symbol=excluded.yahoo_symbol,
            industry_code=excluded.industry_code,
            industry_name=excluded.industry_name,
            updated_at=excluded.updated_at
        """,
        [(c, n, ex, ys, ic, iname, now_iso) for (c, n, ex, ys, ic, iname) in records],
    )
    if snapshots:
        conn.executemany(
            """
            INSERT INTO daily_prices (code, date, open, high, low, close, adj_close, volume)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(code, date) DO UPDATE SET
                open=excluded.open,
                high=excluded.high,
                low=excluded.low,
                close=excluded.close,
                volume=excluded.volume
            """,
            snapshots,
        )
    conn.commit()


def refresh_stock_stats_and_summary(conn):
    conn.execute(
        """
        UPDATE stocks
        SET
            bar_count = COALESCE((SELECT COUNT(*) FROM daily_prices d WHERE d.code = stocks.code), 0),
            last_date = (SELECT MAX(date) FROM daily_prices d WHERE d.code = stocks.code),
            last_close = (
                SELECT close FROM daily_prices d
                WHERE d.code = stocks.code
                ORDER BY date DESC LIMIT 1
            )
        """
    )
    conn.commit()

    cur = conn.execute(
        """
        SELECT code, name, exchange, industry_code, industry_name, last_date, last_close, bar_count
        FROM stocks
        ORDER BY industry_code, code
        """
    )
    sectors = {}
    total_stocks = 0
    for code, name, exchange, ic, iname, ldate, lclose, bcount in cur.fetchall():
        total_stocks += 1
        sec = sectors.setdefault(iname, {"industry_code": ic, "industry_name": iname, "stocks": []})
        sec["stocks"].append({
            "code": code,
            "name": name,
            "exchange": exchange,
            "last_date": ldate,
            "last_close": lclose,
            "bar_count": bcount,
        })

    summary = {
        "generated_at": datetime.now(tz=TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "total_stocks": total_stocks,
        "sector_count": len(sectors),
        "sectors": sorted(sectors.values(), key=lambda x: (-len(x["stocks"]), x["industry_code"])),
    }
    with open(SUMMARY_PATH, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)


def export_all_csv(conn):
    os.makedirs(CSV_DIR, exist_ok=True)
    codes = [r[0] for r in conn.execute("SELECT code FROM stocks ORDER BY code").fetchall()]
    for code in codes:
        rows = conn.execute(
            "SELECT date, open, high, low, close, adj_close, volume FROM daily_prices WHERE code=? ORDER BY date",
            (code,),
        ).fetchall()
        if not rows:
            continue
        out_path = os.path.join(CSV_DIR, f"{code}.csv")
        with open(out_path, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["date", "open", "high", "low", "close", "adj_close", "volume_lots"])
            w.writerows(rows)
    print(f"已匯出 {len(codes)} 檔 CSV 至 {CSV_DIR}", flush=True)


def run_full_backfill(conn, workers=6, force=False):
    cur = conn.execute("SELECT code, yahoo_symbol, bar_count FROM stocks ORDER BY code")
    all_items = cur.fetchall()
    if force:
        targets = [(c, ys) for (c, ys, _) in all_items]
    else:
        targets = [(c, ys) for (c, ys, bc) in all_items if (bc or 0) <= 5]

    print(f"開始抓取全市場 2000~今日 歷史日線：共 {len(targets)} / {len(all_items)} 檔待下載（workers={workers}）", flush=True)
    if not targets:
        return

    lock = threading.Lock()
    completed = 0
    total_rows_added = 0
    t0 = time.time()

    def worker(item):
        code, ys = item
        rows = fetch_yahoo_daily(ys)
        return code, rows

    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        futures = [ex.submit(worker, it) for it in targets]
        pending_inserts = []
        for fut in concurrent.futures.as_completed(futures):
            code, rows = fut.result()
            completed += 1
            if rows:
                for r in rows:
                    pending_inserts.append((code, r[0], r[1], r[2], r[3], r[4], r[5], r[6]))
                total_rows_added += len(rows)

            if len(pending_inserts) >= 25000 or completed == len(targets):
                with lock:
                    if pending_inserts:
                        conn.executemany(
                            """
                            INSERT OR IGNORE INTO daily_prices (code, date, open, high, low, close, adj_close, volume)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            pending_inserts,
                        )
                        conn.commit()
                        pending_inserts.clear()
                elapsed = time.time() - t0
                rate = completed / max(0.1, elapsed)
                eta = (len(targets) - completed) / max(0.1, rate)
                print(
                    f"[{completed:4d}/{len(targets)}] 累計新增 {total_rows_added:,} 筆日K · 速度 {rate:.1f}檔/秒 · 預估剩餘 {eta:.0f}秒",
                    flush=True,
                )


def main():
    parser = argparse.ArgumentParser(description="Taiwan All-Stocks Historical Downloader")
    parser.add_argument("--mode", choices=["full", "daily"], default="full")
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--force", action="store_true", help="Re-fetch Yahoo history even if already cached")
    parser.add_argument("--export-csv", action="store_true", help="Export per-stock CSV files")
    args = parser.parse_args()

    os.makedirs(DB_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    init_db(conn)

    records, snapshots = fetch_full_directory()
    sync_metadata_and_daily(conn, records, snapshots)

    if args.mode == "full":
        run_full_backfill(conn, workers=args.workers, force=args.force)

    refresh_stock_stats_and_summary(conn)
    if args.export_csv:
        export_all_csv(conn)

    total_bars = conn.execute("SELECT COUNT(*) FROM daily_prices").fetchone()[0]
    total_stocks = conn.execute("SELECT COUNT(*) FROM stocks WHERE bar_count > 0").fetchone()[0]
    print(f"\n[DONE] 資料庫：{DB_PATH}", flush=True)
    print(f"       有K線檔數：{total_stocks} 檔，總日K筆數：{total_bars:,} 筆", flush=True)
    print(f"       族群總表：{SUMMARY_PATH}", flush=True)
    conn.close()


if __name__ == "__main__":
    main()
