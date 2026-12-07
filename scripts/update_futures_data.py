"""
增量同步台指期 (TXF)、小台 (MXF)、微台 (TMF) 最新 5 分 K 與日 K 資料至今日。
來源：永豐金 Shioaji (`api.kbars`)
目標檔案：
  - public/data/txf_5m/{year}.json & public/data/txf_5m/manifest.json
  - public/data/txf_5m.json
  - public/data/txf_1d.json, public/data/mxf_1d.json, public/data/tmf_1d.json
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timedelta, timezone
from typing import Any

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(BASE_DIR, "scripts")
DATA_DIR = os.path.join(BASE_DIR, "public", "data")
TXF_5M_DIR = os.path.join(DATA_DIR, "txf_5m")
MANIFEST_PATH = os.path.join(TXF_5M_DIR, "manifest.json")
LEGACY_5M_PATH = os.path.join(DATA_DIR, "txf_5m.json")
KEYS_FILE = os.path.join(SCRIPTS_DIR, "shioaji_keys.json")

TZ_TW = timezone(timedelta(hours=8))
TZ_UTC = timezone.utc
TW_OFFSET_SEC = 8 * 3600


def _is_valid_session_hm(hm: int) -> bool:
    return (8 * 60 + 45 <= hm < 13 * 60 + 45) or hm >= 15 * 60 or hm < 5 * 60


def _is_day_session_hm(hm: int) -> bool:
    return 8 * 60 + 45 <= hm < 13 * 60 + 45


def _kbars_to_5m_and_daily(kb: Any) -> tuple[dict[int, list[int]], dict[str, dict[str, int]]]:
    """
    將 Shioaji 1 分 K (kb.ts 為台灣時間以 naive UTC ns 儲存、且為 K 棒結束時間)
    轉換為 [epoch_min_utc_open, o, h, l, c, v] 5 分 K 與日盤日 K。
    """
    bars_5m: dict[int, list[int]] = {}
    daily_day: dict[str, dict[str, int]] = {}

    ts_arr = kb.ts
    opens, highs, lows, closes, vols = kb.Open, kb.High, kb.Low, kb.Close, kb.Volume
    for i in range(len(ts_arr)):
        o = int(round(float(opens[i])))
        h = int(round(float(highs[i])))
        l = int(round(float(lows[i])))
        c = int(round(float(closes[i])))
        v = max(0, int(vols[i]))
        if o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue

        # Shioaji 1m ts 代表結束分鐘，減 60 秒即為該 1 分 K 開盤時間（naive TW timestamp）
        open_naive_sec = (int(ts_arr[i]) // 1_000_000_000) - 60
        dt_tw = datetime.fromtimestamp(open_naive_sec, TZ_UTC)
        hm = dt_tw.hour * 60 + dt_tw.minute
        if not _is_valid_session_hm(hm):
            continue

        bucket_naive_sec = (open_naive_sec // 300) * 300
        epoch_min = (bucket_naive_sec - TW_OFFSET_SEC) // 60
        cur = bars_5m.get(epoch_min)
        if cur is None:
            bars_5m[epoch_min] = [epoch_min, o, h, l, c, v]
        else:
            if h > cur[2]:
                cur[2] = h
            if l < cur[3]:
                cur[3] = l
            cur[4] = c
            cur[5] += v

        if _is_day_session_hm(hm):
            d_str = dt_tw.strftime("%Y-%m-%d")
            dcur = daily_day.get(d_str)
            if dcur is None:
                daily_day[d_str] = {"d": d_str, "o": o, "h": h, "l": l, "c": c, "v": v}
            else:
                if h > dcur["h"]:
                    dcur["h"] = h
                if l < dcur["l"]:
                    dcur["l"] = l
                dcur["c"] = c
                dcur["v"] += v

    return bars_5m, daily_day


def _fmt_tw_min(epoch_min: int) -> str:
    return datetime.fromtimestamp(epoch_min * 60, TZ_TW).strftime("%Y-%m-%d %H:%M")


def sync_all_with_api(api: Any) -> dict[str, Any]:
    now_tw = datetime.now(TZ_TW)
    end_date = (now_tw + timedelta(days=1)).strftime("%Y-%m-%d")

    # 1. Determine start fetch date from existing manifest / daily endDate
    manifest = json.load(open(MANIFEST_PATH, "r", encoding="utf-8"))
    years_list = manifest.get("years", [])
    latest_year = max((int(y["year"]) for y in years_list), default=now_tw.year)

    year_path = os.path.join(TXF_5M_DIR, f"{latest_year}.json")
    last_5m_min = 0
    if os.path.exists(year_path):
        yd = json.load(open(year_path, "r", encoding="utf-8"))
        if yd.get("bars"):
            last_5m_min = int(yd["bars"][-1][0])

    # Fetch starting 2 days before last recorded 5m bar (minimum safe overlap)
    if last_5m_min > 0:
        start_dt = datetime.fromtimestamp(last_5m_min * 60, TZ_TW) - timedelta(days=2)
    else:
        start_dt = now_tw - timedelta(days=14)
    start_date = start_dt.strftime("%Y-%m-%d")

    # Fetch TXFR1, MXFR1, TMFR1
    contracts = [
        ("TXF", "TXFR1", "txf_1d.json"),
        ("MXF", "MXFR1", "mxf_1d.json"),
        ("TMF", "TMFR1", "tmf_1d.json"),
    ]

    txf_5m_new: dict[int, list[int]] = {}
    daily_updates: dict[str, str] = {}

    for sym, code, daily_fname in contracts:
        c = getattr(getattr(api.Contracts.Futures, sym), code, None)
        if c is None:
            continue
        kb = api.kbars(contract=c, start=start_date, end=end_date)
        bars_5m, daily_day = _kbars_to_5m_and_daily(kb)
        if sym == "TXF":
            txf_5m_new = bars_5m

        daily_path = os.path.join(DATA_DIR, daily_fname)
        if os.path.exists(daily_path) and daily_day:
            dd = json.load(open(daily_path, "r", encoding="utf-8"))
            existing_map = {row["d"]: row for row in dd.get("daily", [])}
            # Preserve historical days before our Shioaji window; append/update recent days from window start+1 day
            cutoff_d = (start_dt + timedelta(days=1)).strftime("%Y-%m-%d")
            for d_str, row in daily_day.items():
                if d_str >= cutoff_d or d_str not in existing_map:
                    existing_map[d_str] = row
            merged_daily = [existing_map[k] for k in sorted(existing_map.keys())]
            dd["daily"] = merged_daily
            dd["count"] = len(merged_daily)
            dd["startDate"] = merged_daily[0]["d"]
            dd["endDate"] = merged_daily[-1]["d"]
            with open(daily_path, "w", encoding="utf-8") as f:
                json.dump(dd, f, ensure_ascii=False, separators=(",", ":"))
            daily_updates[sym] = dd["endDate"]

    # Update per-year 5m files & manifest
    if txf_5m_new:
        cutoff_min = max(0, last_5m_min - 60)  # keep prior bars untouched except tiny safe overlap
        by_year: dict[int, dict[int, list[int]]] = {}
        for em, bar in txf_5m_new.items():
            if last_5m_min > 0 and em < last_5m_min:
                continue
            yr = datetime.fromtimestamp(em * 60, TZ_TW).year
            by_year.setdefault(yr, {})[em] = bar

        year_meta_map = {int(y["year"]): y for y in years_list}
        for yr, new_map in sorted(by_year.items()):
            yp = os.path.join(TXF_5M_DIR, f"{yr}.json")
            if os.path.exists(yp):
                yd = json.load(open(yp, "r", encoding="utf-8"))
                bar_map = {int(b[0]): b for b in yd.get("bars", [])}
            else:
                yd = {"symbol": "TXF", "year": yr, "timeframe": "5m", "count": 0, "bars": []}
                bar_map = {}

            for em, bar in new_map.items():
                if em >= cutoff_min or em not in bar_map:
                    bar_map[em] = bar

            sorted_bars = [bar_map[k] for k in sorted(bar_map.keys())]
            yd["count"] = len(sorted_bars)
            yd["bars"] = sorted_bars
            raw_json = json.dumps(yd, ensure_ascii=False, separators=(",", ":"))
            with open(yp, "w", encoding="utf-8") as f:
                f.write(raw_json)

            year_meta_map[yr] = {
                "year": yr,
                "url": f"/data/txf_5m/{yr}.json",
                "count": len(sorted_bars),
                "bytes": os.path.getsize(yp),
                "first": _fmt_tw_min(sorted_bars[0][0]),
                "last": _fmt_tw_min(sorted_bars[-1][0]),
            }

        ordered_years = [year_meta_map[y] for y in sorted(year_meta_map.keys(), reverse=True)]
        manifest["years"] = ordered_years
        manifest["totalBars"] = sum(int(y["count"]) for y in ordered_years)
        manifest["totalBytes"] = sum(int(y["bytes"]) for y in ordered_years)
        with open(MANIFEST_PATH, "w", encoding="utf-8") as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)

        # Also refresh legacy public/data/txf_5m.json tail (~55,000 bars)
        if os.path.exists(LEGACY_5M_PATH):
            combined_recent: list[list[int]] = []
            for y_item in sorted(ordered_years, key=lambda x: x["year"]):
                if y_item["year"] >= latest_year - 1:
                    yp = os.path.join(TXF_5M_DIR, f"{y_item['year']}.json")
                    if os.path.exists(yp):
                        combined_recent.extend(json.load(open(yp, "r", encoding="utf-8")).get("bars", []))
            if combined_recent:
                tail = combined_recent[-55000:]
                legacy_obj = {
                    "symbol": "TXF",
                    "source": "Capital API (TX00 全盤 5分K) + Sinopac Shioaji",
                    "unit": "epochMin_TW_open_OHLCV",
                    "count": len(tail),
                    "startTs": int(tail[0][0]) * 60000,
                    "endTs": int(tail[-1][0]) * 60000,
                    "bars": tail,
                }
                with open(LEGACY_5M_PATH, "w", encoding="utf-8") as f:
                    json.dump(legacy_obj, f, ensure_ascii=False, separators=(",", ":"))

    latest_5m_str = manifest["years"][0]["last"] if manifest.get("years") else ""
    return {
        "ok": True,
        "latest5m": latest_5m_str,
        "totalBars": manifest.get("totalBars"),
        "dailyEnd": daily_updates,
    }


def main():
    import shioaji as sj

    with open(KEYS_FILE, "r", encoding="utf-8") as f:
        creds = json.load(f)
    api = sj.Shioaji(simulation=False)
    api.login(api_key=creds["api_key"], secret_key=creds["secret_key"])
    try:
        res = sync_all_with_api(api)
        print("Sync complete:", json.dumps(res, ensure_ascii=False))
    finally:
        api.logout()


if __name__ == "__main__":
    main()
