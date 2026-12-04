"""
Builds a comprehensive, multi-layered Taiwan Stock Market Sector & Concept Group database
inside stock_db/tw_stocks.db and exports stock_db/market_groups.json.

Sources:
  1. Official TWSE & TPEx 36 industry classifications (100% of 2,418 stocks in tw_stocks.db)
  2. Yahoo TW /class Electronics Sub-Industries (35 groups, full pagination via StockServices.getClassQuotes)
  3. Yahoo TW /class Concept Stocks (101 groups, full pagination)
  4. Yahoo TW /class Consortium Groups (65 groups, full pagination)
  5. Curated 2025-2026 core market themes not isolated in Yahoo /class (e.g. 矽光子/CPO, CoWoS先進封裝, 散熱與液冷, 重電與強韌電網, 記憶體, ABF載板/CCL, 貨櫃散裝, 航空)
  6. Complete ETF/ETN sub-classification covering 100% of all 369 ETF/ETN tickers.
"""

import concurrent.futures
import json
import os
import re
import sqlite3
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

TZ = timezone(timedelta(hours=8))
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE_DIR, "stock_db", "tw_stocks.db")
OUT_JSON = os.path.join(BASE_DIR, "stock_db", "market_groups.json")

CURATED_THEMES = {
    "矽光子/CPO": [
        "2330", "3081", "3163", "3363", "3450", "4979", "6442", "6451",
        "3265", "4908", "6530", "3105", "2455", "8086", "6190", "4977",
    ],
    "CoWoS先進封裝與設備": [
        "2330", "3711", "2449", "6239", "3131", "3583", "6187", "6640",
        "5443", "2467", "3413", "6515", "6510", "6223", "3680", "2404",
        "6196", "6139", "5536", "6613", "1560", "1717", "1711",
    ],
    "散熱與液冷": [
        "3017", "3324", "3483", "3653", "8996", "2421", "6230", "3071",
        "6805", "2308", "2301", "6275", "2486", "3338",
    ],
    "重電與強韌電網": [
        "1503", "1513", "1514", "1519", "1504", "2371", "1609", "1605",
        "1608", "1618", "1529", "6806", "6869", "6994", "1603", "1616",
    ],
    "記憶體/DRAM/NAND": [
        "2408", "2344", "2337", "6770", "8299", "3260", "4967", "2451",
        "8271", "8088", "3006", "5351", "4973", "8110", "8150", "2441",
    ],
    "ABF載板與CCL銅箔基板": [
        "3037", "8046", "3189", "2383", "6274", "6213", "2368", "3044",
        "2313", "4958", "8358", "1815", "1802",
    ],
    "IC設計核心": [
        "2454", "3034", "2379", "5274", "3661", "3443", "6415", "4966",
        "5269", "3529", "6531", "6533", "6643", "2458", "3227", "4919",
        "4968", "3014", "3035", "3545", "8016", "6138", "6756", "8261",
        "8081", "6732", "5272", "3588", "6679",
    ],
    "貨櫃與散裝航運": [
        "2603", "2609", "2615", "2606", "2637", "2605", "2612", "2617",
        "5608", "2641", "2601", "2614",
    ],
    "航空雙雄與旅遊航空": [
        "2618", "2610", "6757", "2646",
    ],
    "封測族群": [
        "3711", "2449", "6239", "3264", "6257", "6147", "8150", "2441",
        "6515", "6510", "6223", "3374", "6525",
    ],
    "晶圓代工與矽晶圓": [
        "2330", "2303", "5347", "6770", "6488", "5483", "6182", "3532",
        "3707", "3016",
    ],
}


def fetch_text(url, timeout=20):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", errors="replace")


def fetch_yahoo_category_definitions():
    html = fetch_text("https://tw.stock.yahoo.com/class")
    sections = [
        ("ELECTRONICS_INDUSTRY", "電子細分產業", "電子產業"),
        ("CONCEPT_STOCK", "概念族群", "概念股"),
        ("CONSORTIUM_STOCK", "集團股", "集團股"),
    ]
    defs = []
    for sec_id, group_type, cat_label in sections:
        pos = html.find(f'id="{sec_id}"')
        if pos < 0:
            continue
        end_pos = html.find('id="', pos + 20)
        chunk = html[pos:end_pos] if end_pos > pos else html[pos:pos + 35000]
        links = re.findall(r'href="(/class-quote\?[^"]+)"[^>]*>([^<]+)<', chunk)
        seen_names = set()
        for href, name in links:
            clean_name = name.strip()
            if not clean_name or clean_name in seen_names:
                continue
            seen_names.add(clean_name)
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(href.replace("&amp;", "&")).query)
            cat_name = qs.get("category", [clean_name])[0]
            lbl_name = qs.get("categoryLabel", [cat_label])[0]
            defs.append((group_type, clean_name, cat_name, lbl_name))
    return defs


def fetch_yahoo_group_members(item):
    group_type, display_name, cat_name, cat_label = item
    codes = []
    offset = 0
    for _ in range(15):
        u = (
            f"https://tw.stock.yahoo.com/_td-stock/api/resource/StockServices.getClassQuotes;"
            f"categoryName={urllib.parse.quote(cat_name)};"
            f"categoryLabel={urllib.parse.quote(cat_label)};offset={offset}"
        )
        for attempt in range(3):
            try:
                data = json.loads(fetch_text(u, timeout=15))
                lst = data.get("list") or []
                for row in lst:
                    sym = str(row.get("symbol") or "")
                    code = sym.split(".")[0].strip().upper()
                    if code:
                        codes.append(code)
                pg = data.get("pagination") or {}
                nxt = pg.get("nextOffset")
                if not nxt:
                    return group_type, display_name, sorted(set(codes))
                offset = int(nxt)
                break
            except Exception:
                time.sleep(0.4 * (attempt + 1))
        else:
            break
    return group_type, display_name, sorted(set(codes))


def classify_etf(code, name):
    n = str(name or "").upper()
    if code.endswith("A") and "主動" in n:
        return "ETF-主動式"
    if any(k in n for k in ["正2", "反1", "2X", "1X", "槓桿", "反向", "期", "黃金", "原油", "石油", "白銀", "黃豆", "銅", "美元", "日圓", "恐慌", "VIX"]):
        return "ETF-槓桿反向與期貨"
    if any(k in n for k in ["債", "公債", "美債", "公司債", "投等", "高收債", "金融債", "ESG債"]):
        return "ETF-債券/美債"
    if any(k in n for k in ["高股息", "高息", "優息", "息利", "高填息", "永續高息", "動能高息", "領息"]):
        return "ETF-高股息"
    if any(k in n for k in ["美國", "標普", "S&P", "那斯達克", "NASDAQ", "費半", "道瓊", "羅素", "全球", "日本", "東證", "日經", "歐洲", "印度", "越南", "中國", "陸股", "深中小", "上證", "滬深", "香港", "恆生", "恒生", "韓", "太空", "跨國", "FANG", "科技巨頭"]):
        return "ETF-海外美股全球"
    if any(k in n for k in ["半導體", "AI", "科技", "5G", "電動車", "智能車", "電池", "通訊", "晶片", "台灣IC", "IC設計", "關鍵半導體", "創新科技", "機器人", "數位"]):
        return "ETF-科技半導體AI"
    if any(k in n for k in ["台灣50", "50", "100", "市值", "藍籌", "旗艦", "領袖", "龍頭", "卓越50", "加權", "中型", "中小"]):
        return "ETF-市值權值"
    if "主動" in n:
        return "ETF-主動式"
    return "ETF-其他與主題"


def main():
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS market_groups (
            group_id TEXT PRIMARY KEY,
            group_type TEXT NOT NULL,
            group_name TEXT NOT NULL,
            member_count INTEGER DEFAULT 0
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS stock_group_map (
            group_id TEXT NOT NULL,
            code TEXT NOT NULL,
            PRIMARY KEY (group_id, code)
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_sgm_code ON stock_group_map(code);")
    conn.execute("DELETE FROM market_groups;")
    conn.execute("DELETE FROM stock_group_map;")

    all_stocks = {}
    for code, name, ex, ic, iname, lclose, ldate, bcount in conn.execute(
        "SELECT code, name, exchange, industry_code, industry_name, last_close, last_date, bar_count FROM stocks"
    ).fetchall():
        all_stocks[code] = {
            "code": code,
            "name": name,
            "exchange": ex,
            "industry_code": ic,
            "industry_name": iname,
            "last_close": lclose,
            "last_date": ldate,
            "bar_count": bcount,
        }

    groups_dict = {}  # group_id -> {group_id, group_type, group_name, codes:set}

    def add_member(g_type, g_name, code):
        if code not in all_stocks:
            return
        gid = f"{g_type}:{g_name}"
        if gid not in groups_dict:
            groups_dict[gid] = {
                "group_id": gid,
                "group_type": g_type,
                "group_name": g_name,
                "codes": set(),
            }
        groups_dict[gid]["codes"].add(code)

    # 1. Official 36 TWSE/TPEx industries + ETF fine-grained classes
    for code, s in all_stocks.items():
        add_member("官方產業", s["industry_name"], code)
        if s["industry_code"] == "ETF":
            etf_cls = classify_etf(code, s["name"])
            add_member("ETF分類", etf_cls, code)

    # 2. Scrape Yahoo TW 35 Electronics Sub-Industries + 101 Concepts + 65 Consortiums
    defs = fetch_yahoo_category_definitions()
    print(f"從 Yahoo 股市取得 {len(defs)} 個細分產業／概念／集團定義，開始抓取完整成分股名單...", flush=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        results = list(ex.map(fetch_yahoo_group_members, defs))

    for g_type, g_name, codes in results:
        for c in codes:
            add_member(g_type, g_name, c)

    # 3. Merge curated 2025-2026 core themes (cross-checked against tw_stocks.db)
    for g_name, codes in CURATED_THEMES.items():
        for c in codes:
            add_member("熱門核心題材", g_name, c)

    # Persist to SQLite
    group_rows = []
    map_rows = []
    for gid, g in groups_dict.items():
        if not g["codes"]:
            continue
        group_rows.append((gid, g["group_type"], g["group_name"], len(g["codes"])))
        for c in sorted(g["codes"]):
            map_rows.append((gid, c))

    conn.executemany(
        "INSERT INTO market_groups (group_id, group_type, group_name, member_count) VALUES (?, ?, ?, ?)",
        group_rows,
    )
    conn.executemany(
        "INSERT INTO stock_group_map (group_id, code) VALUES (?, ?)",
        map_rows,
    )
    conn.commit()

    # Build structured JSON organized by group_type
    by_type = {}
    for gid, g in groups_dict.items():
        if not g["codes"]:
            continue
        t = g["group_type"]
        members = [all_stocks[c] for c in sorted(g["codes"])]
        by_type.setdefault(t, []).append({
            "group_id": gid,
            "group_name": g["group_name"],
            "member_count": len(members),
            "stocks": members,
        })

    for t in by_type:
        by_type[t].sort(key=lambda x: (-x["member_count"], x["group_name"]))

    out_payload = {
        "generated_at": datetime.now(tz=TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "total_stocks": len(all_stocks),
        "total_groups": len(group_rows),
        "total_mappings": len(map_rows),
        "categories": {
            t: {
                "group_count": len(by_type[t]),
                "groups": by_type[t],
            }
            for t in ["熱門核心題材", "電子細分產業", "概念族群", "集團股", "ETF分類", "官方產業"]
            if t in by_type
        },
    }
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(out_payload, f, ensure_ascii=False, indent=2)

    print(f"\n[DONE] 已建立完整台股市場族群資料庫：")
    print(f"       總族群數：{len(group_rows)} 個，總對應筆數：{len(map_rows):,} 筆")
    for t in ["熱門核心題材", "電子細分產業", "概念族群", "集團股", "ETF分類", "官方產業"]:
        if t in by_type:
            print(f"       - {t}: {len(by_type[t])} 組")
    print(f"       輸出 JSON：{OUT_JSON}")
    print(f"       SQLite 資料表：tw_stocks.db (market_groups, stock_group_map)")
    conn.close()


if __name__ == "__main__":
    main()
