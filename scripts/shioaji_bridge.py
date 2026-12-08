"""
永豐金 Shioaji 本機極速即時報價橋接伺服器 (HTTP + WebSocket)
- 靜態託管 public/ 看盤網頁於 http://127.0.0.1:8765/#stock
- 透過永豐 Shioaji 推播毫秒級台股逐筆 Tick 與五檔 (ws://127.0.0.1:8765/ws)
- 提供 /api/stock-quote 與 /api/stock-batch（直接呼叫 Shioaji snapshots + 即時快取）
- 轉發 /api/stock-history、/api/quote、/api/intraday 至線上代理伺服器，期貨與歷史 K 線完整相容
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sqlite3
import threading
import time
import urllib.request
import webbrowser
from datetime import datetime, timedelta, timezone
from typing import Any

TZ_TW = timezone(timedelta(hours=8))

import aiohttp
from aiohttp import web
import shioaji as sj

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUBLIC_DIR = os.path.join(BASE_DIR, "public")
SCRIPTS_DIR = os.path.join(BASE_DIR, "scripts")
DB_PATH = os.path.join(BASE_DIR, "stock_db", "tw_stocks.db")
KEYS_FILE = os.path.join(SCRIPTS_DIR, "shioaji_keys.json")
UPSTREAM_ORIGIN = "https://txf-live.pages.dev"
MAX_GROUP_SUBS = 40


def load_credentials() -> tuple[str, str]:
    api_key = os.environ.get("SJ_API_KEY", "").strip()
    secret_key = os.environ.get("SJ_SEC_KEY", "").strip()
    if api_key and secret_key:
        return api_key, secret_key
    if os.path.exists(KEYS_FILE):
        with open(KEYS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        api_key = str(data.get("api_key", "")).strip()
        secret_key = str(data.get("secret_key", "")).strip()
    if not api_key or not secret_key:
        raise RuntimeError(
            "找不到永豐 API Key / Secret Key，請先執行「點我測試永豐即時報價.bat」並勾選記住金鑰。"
        )
    return api_key, secret_key


class ShioajiBridge:
    """Manages a single Shioaji production session and fans out ticks/bidasks to WebSocket clients."""

    def __init__(self, loop: asyncio.AbstractEventLoop, simulation: bool = False):
        self.loop = loop
        self.simulation = simulation
        self.api: sj.Shioaji | None = None
        self.ready = False
        self.error: str | None = None
        self.lock = threading.RLock()
        self.quote_cache: dict[str, dict[str, Any]] = {}
        self.fut_cache: dict[str, dict[str, Any]] = {}
        self.txf_target_code: str = ""
        self.txf_subscribed = False
        self.primary_sub: str | None = None
        self.group_subs: list[str] = []
        self.active_tick_subs: set[str] = set()
        self.active_bidask_subs: set[str] = set()
        self.clients: dict[web.WebSocketResponse, dict[str, Any]] = {}
        self._groups_data: dict[str, Any] | None = None
        self._groups_mtime: float = 0.0
        self._ranking_last_snap: dict[str, float] = {}
        self._ranking_refreshing: set[str] = set()
        self._ranking_lock = threading.Lock()

    @staticmethod
    def _extract_book_levels(prices: Any, vols: Any) -> list[dict[str, Any]]:
        levels = []
        for p, v in zip(prices or [], vols or []):
            fp = float(p or 0)
            if fp > 0:
                levels.append({"price": fp, "vol": int(v or 0)})
        return levels[:5]

    def _contract_meta(self, contract: Any) -> tuple[str, str, float]:
        ex_raw = str(getattr(contract, "exchange", "TSE"))
        ex_label = "上櫃" if "OTC" in ex_raw else "上市"
        name = str(getattr(contract, "name", "") or getattr(contract, "code", ""))
        ref = float(getattr(contract, "reference", 0) or 0)
        return name, ex_label, ref

    def _get_contract(self, code: str):
        if not self.api or not self.ready:
            return None
        clean = str(code or "").strip().upper()
        if not clean:
            return None
        c = None
        try:
            c = self.api.Contracts.Stocks.get(clean)
        except Exception:
            c = None
        if c is None:
            try:
                c = self.api.Contracts.Stocks[clean]
            except Exception:
                c = None
        return c

    def _fmt_time(self, t_val: Any) -> str:
        s = str(t_val or "")
        if len(s) >= 8 and ":" in s:
            return s[:8]
        return datetime.now().strftime("%H:%M:%S")

    def _update_cache_from_snapshot(self, contract: Any, snap: Any) -> dict[str, Any]:
        code = str(snap.code)
        name, ex_label, ref = self._contract_meta(contract)
        close_p = float(getattr(snap, "close", 0) or 0)
        chg = float(getattr(snap, "change_price", 0) or 0)
        if ref <= 0 and close_p > 0:
            ref = round(close_p - chg, 4)
        open_p = float(getattr(snap, "open", 0) or close_p)
        high_p = float(getattr(snap, "high", 0) or close_p)
        low_p = float(getattr(snap, "low", 0) or close_p)
        vol = int(getattr(snap, "total_volume", 0) or 0)
        tick_vol = int(getattr(snap, "volume", 0) or 0)
        buy_p = float(getattr(snap, "buy_price", 0) or 0)
        buy_v = int(getattr(snap, "buy_volume", 0) or 0)
        sell_p = float(getattr(snap, "sell_price", 0) or 0)
        sell_v = int(getattr(snap, "sell_volume", 0) or 0)

        prev = self.quote_cache.get(code, {})
        bids = prev.get("bids") or ([{"price": buy_p, "vol": buy_v}] if buy_p > 0 else [])
        asks = prev.get("asks") or ([{"price": sell_p, "vol": sell_v}] if sell_p > 0 else [])
        if buy_p > 0 and bids:
            bids[0] = {"price": buy_p, "vol": bids[0].get("vol", buy_v) or buy_v}
        if sell_p > 0 and asks:
            asks[0] = {"price": sell_p, "vol": asks[0].get("vol", sell_v) or sell_v}

        ts_ns = int(getattr(snap, "ts", 0) or 0)
        t_str = (
            datetime.fromtimestamp(ts_ns / 1e9, timezone.utc).strftime("%H:%M:%S")
            if ts_ns > 1_000_000_000_000
            else datetime.now().strftime("%H:%M:%S")
        )

        entry = {
            "symbol": code,
            "name": name,
            "exchange": ex_label,
            "price": close_p,
            "refPrice": ref,
            "open": open_p,
            "high": high_p,
            "low": low_p,
            "volume": vol,
            "tickVol": tick_vol,
            "chg": round(close_p - ref, 4) if ref > 0 else chg,
            "chgPct": round(((close_p - ref) / ref) * 100, 2) if ref > 0 else float(getattr(snap, "change_rate", 0) or 0),
            "time": t_str,
            "source": "永豐 Shioaji",
            "bids": bids,
            "asks": asks,
            "bid1": buy_p if buy_p > 0 else (bids[0]["price"] if bids else None),
            "ask1": sell_p if sell_p > 0 else (asks[0]["price"] if asks else None),
        }
        self.quote_cache[code] = entry
        return entry

    def connect_sync(self):
        try:
            api_key, secret_key = load_credentials()
            api = sj.Shioaji(simulation=self.simulation)
            self.api = api
            accounts = api.login(api_key=api_key, secret_key=secret_key, subscribe_trade=False)
            print(f"[Shioaji] 登入成功 (simulation={self.simulation})，帳戶數={len(accounts)}", flush=True)

            @api.on_tick_stk_v1()
            def _on_tick(exchange, tick):
                try:
                    code = str(tick.code)
                    price = float(getattr(tick, "close", 0) or 0)
                    if price <= 0:
                        return
                    contract = self._get_contract(code)
                    name, ex_label, ref = self._contract_meta(contract) if contract else (code, "上市", 0.0)
                    prev = self.quote_cache.get(code, {})
                    if ref <= 0:
                        ref = float(prev.get("refPrice", 0) or price)
                    open_p = float(getattr(tick, "open", 0) or prev.get("open", 0) or price)
                    high_p = float(getattr(tick, "high", 0) or max(prev.get("high", price), price))
                    low_p = float(getattr(tick, "low", 0) or min(prev.get("low", price), price))
                    total_vol = int(getattr(tick, "total_volume", 0) or prev.get("volume", 0) or 0)
                    vol = int(getattr(tick, "volume", 0) or 1)
                    t_str = self._fmt_time(getattr(tick, "time", None))

                    entry = dict(prev)
                    entry.update(
                        {
                            "symbol": code,
                            "name": name,
                            "exchange": ex_label,
                            "price": price,
                            "refPrice": ref,
                            "open": open_p,
                            "high": high_p,
                            "low": low_p,
                            "volume": total_vol,
                            "tickVol": vol,
                            "chg": round(price - ref, 4) if ref > 0 else 0,
                            "chgPct": round(((price - ref) / ref) * 100, 2) if ref > 0 else 0,
                            "time": t_str,
                            "source": "永豐 Shioaji",
                        }
                    )
                    self.quote_cache[code] = entry
                    payload = {
                        "type": "tick",
                        "symbol": code,
                        "name": name,
                        "exchange": ex_label,
                        "price": price,
                        "vol": vol,
                        "totalVol": total_vol,
                        "open": open_p,
                        "high": high_p,
                        "low": low_p,
                        "refPrice": ref,
                        "chg": entry["chg"],
                        "chgPct": entry["chgPct"],
                        "time": t_str,
                        "simtrade": bool(getattr(tick, "simtrade", 0)),
                    }
                    self.loop.call_soon_threadsafe(asyncio.create_task, self.broadcast(payload))
                except Exception as exc:
                    print(f"[on_tick 錯誤] {exc}", flush=True)

            @api.on_bidask_stk_v1()
            def _on_bidask(exchange, bidask):
                try:
                    code = str(bidask.code)
                    bids = self._extract_book_levels(getattr(bidask, "bid_price", None), getattr(bidask, "bid_volume", None))
                    asks = self._extract_book_levels(getattr(bidask, "ask_price", None), getattr(bidask, "ask_volume", None))
                    t_str = self._fmt_time(getattr(bidask, "time", None))

                    prev = self.quote_cache.get(code)
                    if prev is not None:
                        if bids:
                            prev["bids"] = bids
                            prev["bid1"] = bids[0]["price"]
                        if asks:
                            prev["asks"] = asks
                            prev["ask1"] = asks[0]["price"]

                    payload = {
                        "type": "bidask",
                        "symbol": code,
                        "bids": bids,
                        "asks": asks,
                        "time": t_str,
                        "simtrade": bool(getattr(bidask, "simtrade", 0)),
                    }
                    self.loop.call_soon_threadsafe(asyncio.create_task, self.broadcast(payload))
                except Exception as exc:
                    print(f"[on_bidask 錯誤] {exc}", flush=True)

            @api.on_tick_fop_v1()
            def _on_tick_fop(exchange, tick):
                try:
                    code = str(tick.code)
                    if self.txf_target_code and code != self.txf_target_code and not code.startswith("TXF"):
                        return
                    price = float(getattr(tick, "close", 0) or 0)
                    if price <= 0:
                        return
                    prev = self.fut_cache.get("TXF", {})
                    ref = float(prev.get("refPrice", 0) or price)
                    open_p = float(getattr(tick, "open", 0) or prev.get("open", 0) or price)
                    high_p = float(getattr(tick, "high", 0) or max(prev.get("high", price), price))
                    low_p = float(getattr(tick, "low", 0) or min(prev.get("low", price), price))
                    total_vol = int(getattr(tick, "total_volume", 0) or prev.get("volume", 0) or 0)
                    vol = int(getattr(tick, "volume", 0) or 1)
                    t_str = self._fmt_time(getattr(tick, "time", None))

                    entry = dict(prev)
                    entry.update(
                        {
                            "symbol": "TXF",
                            "contractCode": code,
                            "price": price,
                            "refPrice": ref,
                            "open": open_p,
                            "high": high_p,
                            "low": low_p,
                            "volume": total_vol,
                            "tickVol": vol,
                            "time": t_str,
                            "source": "永豐 Shioaji 期貨",
                        }
                    )
                    self.fut_cache["TXF"] = entry
                    payload = {
                        "type": "fut_tick",
                        "symbol": "TXF",
                        "contractCode": code,
                        "price": price,
                        "vol": vol,
                        "totalVol": total_vol,
                        "open": open_p,
                        "high": high_p,
                        "low": low_p,
                        "refPrice": ref,
                        "time": t_str,
                        "simtrade": bool(getattr(tick, "simtrade", 0)),
                    }
                    self.loop.call_soon_threadsafe(asyncio.create_task, self.broadcast(payload))
                except Exception as exc:
                    print(f"[on_tick_fop 錯誤] {exc}", flush=True)

            @api.on_bidask_fop_v1()
            def _on_bidask_fop(exchange, bidask):
                try:
                    code = str(bidask.code)
                    if self.txf_target_code and code != self.txf_target_code and not code.startswith("TXF"):
                        return
                    bids = self._extract_book_levels(getattr(bidask, "bid_price", None), getattr(bidask, "bid_volume", None))
                    asks = self._extract_book_levels(getattr(bidask, "ask_price", None), getattr(bidask, "ask_volume", None))
                    t_str = self._fmt_time(getattr(bidask, "time", None))

                    prev = self.fut_cache.get("TXF")
                    if prev is not None:
                        if bids:
                            prev["bids"] = bids
                        if asks:
                            prev["asks"] = asks

                    payload = {
                        "type": "fut_bidask",
                        "symbol": "TXF",
                        "contractCode": code,
                        "bids": bids,
                        "asks": asks,
                        "time": t_str,
                        "simtrade": bool(getattr(bidask, "simtrade", 0)),
                    }
                    self.loop.call_soon_threadsafe(asyncio.create_task, self.broadcast(payload))
                except Exception as exc:
                    print(f"[on_bidask_fop 錯誤] {exc}", flush=True)

            self.ready = True
            self.error = None
        except Exception as exc:
            self.ready = False
            self.error = f"{type(exc).__name__}: {exc}"
            print(f"[Shioaji 連線失敗] {self.error}", flush=True)

    def _safe_unsub(self, code: str, bidask_only: bool = False):
        c = self._get_contract(code)
        if not c or not self.api:
            return
        try:
            if code in self.active_bidask_subs:
                self.api.unsubscribe(c, quote_type=sj.QuoteType.BidAsk, version=sj.QuoteVersion.v1)
                self.active_bidask_subs.discard(code)
            if not bidask_only and code in self.active_tick_subs:
                self.api.unsubscribe(c, quote_type=sj.QuoteType.Tick, version=sj.QuoteVersion.v1)
                self.active_tick_subs.discard(code)
        except Exception:
            pass

    def subscribe_primary_sync(self, code: str) -> dict[str, Any] | None:
        with self.lock:
            if not self.ready or not self.api:
                return None
            clean = str(code or "").strip().upper()
            c = self._get_contract(clean)
            if c is None:
                return None

            if self.primary_sub and self.primary_sub != clean:
                old = self.primary_sub
                self._safe_unsub(old, bidask_only=(old in self.group_subs))

            self.primary_sub = clean
            if clean not in self.active_tick_subs:
                self.api.subscribe(c, quote_type=sj.QuoteType.Tick, version=sj.QuoteVersion.v1)
                self.active_tick_subs.add(clean)
            if clean not in self.active_bidask_subs:
                self.api.subscribe(c, quote_type=sj.QuoteType.BidAsk, version=sj.QuoteVersion.v1)
                self.active_bidask_subs.add(clean)

            snaps = self.api.snapshots([c])
            if snaps:
                return self._update_cache_from_snapshot(c, snaps[0])
            return self.quote_cache.get(clean)

    def subscribe_group_sync(self, codes: list[str]):
        with self.lock:
            if not self.ready or not self.api:
                return
            desired = []
            for raw in codes[:MAX_GROUP_SUBS]:
                clean = str(raw or "").strip().upper()
                if clean and clean not in desired and self._get_contract(clean) is not None:
                    desired.append(clean)

            for old in list(self.active_tick_subs):
                if old != self.primary_sub and old not in desired:
                    self._safe_unsub(old, bidask_only=False)

            for code in desired:
                if code not in self.active_tick_subs:
                    c = self._get_contract(code)
                    if c is not None:
                        try:
                            self.api.subscribe(c, quote_type=sj.QuoteType.Tick, version=sj.QuoteVersion.v1)
                            self.active_tick_subs.add(code)
                        except Exception:
                            pass
            self.group_subs = desired

    def fetch_batch_sync(self, codes: list[str]) -> dict[str, dict[str, Any]]:
        with self.lock:
            if not self.ready or not self.api:
                return {}
            contracts = []
            cmap = {}
            for raw in codes[:120]:
                clean = str(raw or "").strip().upper()
                c = self._get_contract(clean)
                if c is not None:
                    contracts.append(c)
                    cmap[clean] = c
            if not contracts:
                return {}

            quotes: dict[str, dict[str, Any]] = {}
            # Shioaji snapshots handles dozens/hundreds smoothly; chunk by 80 to keep RTT crisp
            for i in range(0, len(contracts), 80):
                chunk = contracts[i : i + 80]
                snaps = self.api.snapshots(chunk)
                for s in snaps:
                    c = cmap.get(str(s.code))
                    if c is not None:
                        entry = self._update_cache_from_snapshot(c, s)
                        quotes[entry["symbol"]] = {
                            "code": entry["symbol"],
                            "name": entry["name"],
                            "exchange": entry["exchange"],
                            "price": entry["price"],
                            "refPrice": entry["refPrice"],
                            "chg": entry["chg"],
                            "chgPct": entry["chgPct"],
                            "open": entry["open"],
                            "high": entry["high"],
                            "low": entry["low"],
                            "volume": entry["volume"],
                            "bid1": entry["bid1"],
                            "ask1": entry["ask1"],
                            "time": entry["time"],
                        }
            return quotes

    def _ensure_profile_table(self):
        os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
        conn = sqlite3.connect(DB_PATH)
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS stock_profiles (
                code TEXT PRIMARY KEY,
                company_name TEXT,
                industry TEXT,
                main_business TEXT,
                market_cap TEXT,
                capital TEXT,
                chairman TEXT,
                gm TEXT,
                website TEXT,
                group_name TEXT,
                updated_at TEXT
            )
            """
        )
        conn.commit()
        return conn

    def get_stock_profile_sync(self, code: str) -> dict[str, Any]:
        clean = str(code or "").strip().upper()
        if not clean:
            return {}
        gdata = self._ensure_groups_loaded() or {}
        base = gdata.get("stocks", {}).get(clean)
        is_otc = bool(base and len(base) > 2 and base[2] == 1)

        try:
            conn = self._ensure_profile_table()
            row = conn.execute(
                "SELECT company_name, industry, main_business, market_cap, capital, chairman, gm, website, group_name, updated_at FROM stock_profiles WHERE code = ?",
                (clean,),
            ).fetchone()
            if row and row[2] and (row[0] or row[1]):
                conn.close()
                return {
                    "code": clean,
                    "companyName": row[0] or "",
                    "industry": row[1] or "",
                    "mainBusiness": row[2] or "",
                    "marketCap": row[3] or "",
                    "capital": row[4] or "",
                    "chairman": row[5] or "",
                    "gm": row[6] or "",
                    "website": row[7] or "",
                    "groupName": row[8] or "",
                    "updatedAt": row[9] or "",
                }
        except Exception:
            conn = None

        suffix = "TWO" if is_otc else "TW"
        urls = [f"https://tw.stock.yahoo.com/quote/{clean}.{suffix}/profile"]
        if not base:
            alt_suffix = "TW" if suffix == "TWO" else "TWO"
            urls.append(f"https://tw.stock.yahoo.com/quote/{clean}.{alt_suffix}/profile")

        html = ""
        for u in urls:
            try:
                req = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})
                cand = urllib.request.urlopen(req, timeout=7).read().decode("utf-8", "ignore")
                if "主要經營業務" in cand or "產業類別" in cand or "公司名稱" in cand:
                    html = cand
                    break
            except Exception:
                continue

        if not html:
            if conn:
                conn.close()
            return {"code": clean}

        # Restrict parsing to the actual profile body so <meta>/<script> tags aren't matched
        anchor = html.find(">主要經營業務<")
        if anchor < 0:
            anchor = html.find(">產業類別<")
        if anchor < 0:
            anchor = html.find(">公司名稱<")
        section_start = max(0, anchor - 14000) if anchor >= 0 else 0
        body = html[section_start : (anchor + 1500 if anchor >= 0 else len(html))] if anchor >= 0 else ""

        stop_labels = {
            "公司名稱", "英文簡稱", "董事長", "總經理", "發言人", "發言人職稱",
            "代理發言人", "電話", "總機電話", "傳真", "傳真號碼", "公司地址", "英文地址",
            "網站", "公司網站", "電子郵件", "股務代理", "簽證會計師", "統一編號",
            "成立時間", "掛牌日期", "資本額", "實收資本額", "股本", "已發行普通股數",
            "市值 (百萬)", "市場別", "產業類別", "董監持股比例(%)", "所屬集團",
            "主要經營業務", "配股資訊", "公司簡介", "股利政策", "投資基本資料",
        }

        def pick(label: str) -> str:
            if not body:
                return ""
            idx = body.find(f">{label}<")
            if idx < 0:
                return ""
            seg = body[idx : idx + 700]
            lines = [x.strip() for x in re.sub(r"<[^>]+>", "\n", seg).splitlines() if x.strip()]
            out = []
            for ln in lines[1:]:
                if ln in stop_labels or ln.startswith("配股") or ln.startswith("股東") or "<" in ln or ">" in ln:
                    break
                out.append(ln)
                if label != "主要經營業務":
                    break
            val = "、".join(out)
            return "" if val in {"-", "－"} else val

        prof = {
            "code": clean,
            "companyName": pick("公司名稱"),
            "industry": pick("產業類別"),
            "mainBusiness": pick("主要經營業務"),
            "marketCap": pick("市值 (百萬)"),
            "capital": pick("股本") or pick("實收資本額") or pick("資本額"),
            "chairman": pick("董事長"),
            "gm": pick("總經理"),
            "website": pick("公司網站") or pick("網站"),
            "groupName": pick("所屬集團"),
            "updatedAt": datetime.now(tz=TZ_TW).strftime("%Y-%m-%d"),
        }

        if conn is not None:
            try:
                if prof["mainBusiness"] or prof["companyName"]:
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO stock_profiles
                        (code, company_name, industry, main_business, market_cap, capital, chairman, gm, website, group_name, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            clean, prof["companyName"], prof["industry"], prof["mainBusiness"],
                            prof["marketCap"], prof["capital"], prof["chairman"], prof["gm"],
                            prof["website"], prof["groupName"], prof["updatedAt"],
                        ),
                    )
                    conn.commit()
            except Exception:
                pass
            finally:
                conn.close()
        return prof

    def _ensure_groups_loaded(self) -> dict[str, Any] | None:
        json_path = os.path.join(PUBLIC_DIR, "data", "market_groups.json")
        try:
            mtime = os.path.getmtime(json_path)
            if self._groups_data is None or mtime > self._groups_mtime:
                with open(json_path, "r", encoding="utf-8") as f:
                    self._groups_data = json.load(f)
                self._groups_mtime = mtime
        except Exception:
            pass
        return self._groups_data

    @staticmethod
    def _tw_intraday_factor() -> tuple[bool, float]:
        now = datetime.now(tz=TZ_TW)
        if now.weekday() >= 5:
            return False, 1.0
        hm = now.hour * 100 + now.minute
        if hm < 900 or hm > 1335:
            return False, 1.0
        elapsed = (now.hour - 9) * 60 + now.minute + (now.second / 60.0)
        factor = max(0.12, min(1.0, elapsed / 270.0))
        return True, round(factor, 4)

    def _refresh_snapshots_worker(self, cache_key: str, target_codes: list[str]):
        try:
            contracts = []
            cmap = {}
            for code in target_codes:
                c = self._get_contract(code)
                if c is not None:
                    contracts.append(c)
                    cmap[str(c.code)] = c
            for i in range(0, len(contracts), 150):
                chunk = contracts[i : i + 150]
                with self.lock:
                    if not self.ready or not self.api:
                        break
                    try:
                        snaps = self.api.snapshots(chunk)
                        for s in snaps:
                            c = cmap.get(str(s.code))
                            if c is not None:
                                self._update_cache_from_snapshot(c, s)
                    except Exception:
                        pass
                time.sleep(0.01)
            self._ranking_last_snap[cache_key] = time.time()
        finally:
            with self._ranking_lock:
                self._ranking_refreshing.discard(cache_key)

    def get_sector_rankings_sync(self, cat_name: str = "__ALL__") -> dict[str, Any]:
        gdata = self._ensure_groups_loaded()
        if not gdata:
            return {"groups": [], "topStocks": {}, "ts": datetime.now(tz=TZ_TW).strftime("%H:%M:%S")}

        cats = gdata.get("categories", {})
        if cat_name == "__ALL__":
            target_cats = list(cats.keys())
        elif cat_name in cats:
            target_cats = [cat_name]
        else:
            target_cats = list(cats.keys())

        groups = []
        target_codes: list[str] = []
        seen_codes: set[str] = set()
        for cn in target_cats:
            for g in cats.get(cn, []):
                groups.append((cn, g))
                for c in g.get("codes", []):
                    if c not in seen_codes:
                        seen_codes.add(c)
                        target_codes.append(c)

        stocks_base = gdata.get("stocks", {})
        if cat_name == "__ALL__":
            for code in stocks_base:
                if code not in seen_codes:
                    seen_codes.add(code)
                    target_codes.append(code)

        market_open, intraday_factor = self._tw_intraday_factor()
        now_ts = time.time()
        ttl = 10.0 if market_open else 600.0
        cache_key = ",".join(target_cats)

        with self._ranking_lock:
            last_t = self._ranking_last_snap.get(cache_key, 0.0)
            if self.ready and self.api and (now_ts - last_t) >= ttl and target_codes and cache_key not in self._ranking_refreshing:
                self._ranking_refreshing.add(cache_key)
                threading.Thread(
                    target=self._refresh_snapshots_worker,
                    args=(cache_key, target_codes),
                    daemon=True,
                ).start()

        # Precompute per-stock metrics once (O(N_stocks)) for fast aggregation & stock rankings
        stock_metrics: dict[str, tuple[float | None, float, float, float, int, float]] = {}
        # value: (chg_pct, turnover_eok, avg5_eok, vol_ratio, vol, price)
        for code, base in stocks_base.items():
            live = self.quote_cache.get(code)
            price = None
            chg_pct = None
            vol = 0
            prev_c = None
            if live and live.get("price"):
                price = float(live["price"])
                chg_pct = float(live.get("chgPct") or 0.0)
                vol = int(live.get("volume") or 0)
                prev_c = float(live.get("refPrice") or price)
            elif base and len(base) >= 9 and base[3] is not None:
                price = float(base[3])
                prev_c = float(base[8]) if base[8] else None
                if prev_c and prev_c > 0:
                    chg_pct = ((price - prev_c) / prev_c) * 100.0
                vol = int(base[9]) if len(base) > 9 and base[9] is not None else 0

            to_eok = (price * vol * 1000.0 / 1e8) if (price and price > 0 and vol > 0) else 0.0
            avg_v5 = int(base[10]) if (base and len(base) > 10 and base[10] is not None) else vol
            ref_p = prev_c if (prev_c and prev_c > 0) else (price or 0.0)
            avg5_eok = (ref_p * avg_v5 * 1000.0 / 1e8) if (ref_p > 0 and avg_v5 > 0) else 0.0
            est_eok = (to_eok / intraday_factor) if (market_open and intraday_factor > 0) else to_eok
            s_vr = (est_eok / avg5_eok) if (avg_v5 >= 50 and avg5_eok > 0.02 and to_eok >= 0.05) else 0.0
            stock_metrics[code] = (chg_pct, to_eok, avg5_eok, s_vr, vol, price or 0.0)

        ranked = []
        for cn, g in groups:
            pct_sum = 0.0
            pct_cnt = 0
            up_cnt = 0
            down_cnt = 0
            flat_cnt = 0
            turnover_eok = 0.0
            avg5_eok_sum = 0.0

            for code in g.get("codes", []):
                sm = stock_metrics.get(code)
                if not sm:
                    continue
                chg_pct, to_eok, avg5_eok, _, _, _ = sm
                if chg_pct is not None:
                    pct_sum += chg_pct
                    pct_cnt += 1
                    if chg_pct > 0:
                        up_cnt += 1
                    elif chg_pct < 0:
                        down_cnt += 1
                    else:
                        flat_cnt += 1
                turnover_eok += to_eok
                avg5_eok_sum += avg5_eok

            avg_pct = round(pct_sum / pct_cnt, 2) if pct_cnt > 0 else 0.0
            total_eok = round(turnover_eok, 2)
            avg_turnover_eok = round(turnover_eok / pct_cnt, 2) if pct_cnt > 0 else 0.0
            est_turnover_eok = (turnover_eok / intraday_factor) if (market_open and intraday_factor > 0) else turnover_eok
            vol_ratio = round(est_turnover_eok / avg5_eok_sum, 2) if avg5_eok_sum > 0.05 else 0.0

            ranked.append(
                {
                    "id": g["id"],
                    "name": g["name"],
                    "catName": cn,
                    "count": len(g.get("codes", [])),
                    "pricedCnt": pct_cnt,
                    "avgPct": avg_pct,
                    "upCnt": up_cnt,
                    "downCnt": down_cnt,
                    "flatCnt": flat_cnt,
                    "turnoverEok": total_eok,
                    "avgTurnoverEok": avg_turnover_eok,
                    "volRatio": vol_ratio,
                }
            )

        # Include live snapshot cache for top movers / turnover / volume surge stocks
        top_codes: set[str] = set()
        valid_sm = [(c, sm) for c, sm in stock_metrics.items() if sm[0] is not None and sm[5] > 0]
        if valid_sm:
            valid_sm.sort(key=lambda x: x[1][0], reverse=True)
            for c, _ in valid_sm[:100]:
                top_codes.add(c)
            valid_sm.sort(key=lambda x: x[1][1], reverse=True)
            for c, _ in valid_sm[:100]:
                top_codes.add(c)
            valid_sm.sort(key=lambda x: x[1][3], reverse=True)
            for c, _ in valid_sm[:100]:
                top_codes.add(c)

        top_stocks = {}
        for c in top_codes:
            live = self.quote_cache.get(c)
            if live and live.get("price"):
                top_stocks[c] = {
                    "code": c,
                    "price": live["price"],
                    "refPrice": live.get("refPrice"),
                    "chg": live.get("chg"),
                    "chgPct": live.get("chgPct"),
                    "open": live.get("open"),
                    "high": live.get("high"),
                    "low": live.get("low"),
                    "volume": live.get("volume"),
                    "bid1": live.get("bid1"),
                    "ask1": live.get("ask1"),
                }

        return {
            "ts": datetime.now(tz=TZ_TW).strftime("%H:%M:%S"),
            "marketOpen": market_open,
            "intradayFactor": intraday_factor,
            "groups": ranked,
            "topStocks": top_stocks,
        }

    def subscribe_futures_sync(self) -> dict[str, Any] | None:
        with self.lock:
            if not self.ready or not self.api:
                return None
            txfr1 = getattr(self.api.Contracts.Futures.TXF, "TXFR1", None)
            if txfr1 is None:
                return None
            target = str(getattr(txfr1, "target_code", "") or txfr1.code)
            self.txf_target_code = target
            contract = self.api.Contracts.Futures.TXF.get(target) or txfr1
            if not self.txf_subscribed:
                self.api.subscribe(contract, quote_type=sj.QuoteType.Tick, version=sj.QuoteVersion.v1)
                self.api.subscribe(contract, quote_type=sj.QuoteType.BidAsk, version=sj.QuoteVersion.v1)
                self.txf_subscribed = True
            snaps = self.api.snapshots([txfr1])
            if snaps:
                s = snaps[0]
                close_p = float(getattr(s, "close", 0) or 0)
                chg = float(getattr(s, "change_price", 0) or 0)
                ref = float(getattr(txfr1, "reference", 0) or (close_p - chg))
                prev = self.fut_cache.get("TXF", {})
                buy_p = float(getattr(s, "buy_price", 0) or 0)
                buy_v = int(getattr(s, "buy_volume", 0) or 0)
                sell_p = float(getattr(s, "sell_price", 0) or 0)
                sell_v = int(getattr(s, "sell_volume", 0) or 0)
                bids = prev.get("bids") or ([{"price": buy_p, "vol": buy_v}] if buy_p > 0 else [])
                asks = prev.get("asks") or ([{"price": sell_p, "vol": sell_v}] if sell_p > 0 else [])
                ts_ns = int(getattr(s, "ts", 0) or 0)
                t_str = (
                    datetime.fromtimestamp(ts_ns / 1e9, timezone.utc).strftime("%H:%M:%S")
                    if ts_ns > 1_000_000_000_000
                    else datetime.now().strftime("%H:%M:%S")
                )
                entry = {
                    "symbol": "TXF",
                    "contractCode": target,
                    "price": close_p,
                    "refPrice": ref,
                    "open": float(getattr(s, "open", 0) or close_p),
                    "high": float(getattr(s, "high", 0) or close_p),
                    "low": float(getattr(s, "low", 0) or close_p),
                    "volume": int(getattr(s, "total_volume", 0) or 0),
                    "tickVol": int(getattr(s, "volume", 0) or 1),
                    "time": t_str,
                    "source": "永豐 Shioaji 期貨",
                    "bids": bids,
                    "asks": asks,
                }
                self.fut_cache["TXF"] = entry
                return entry
            return self.fut_cache.get("TXF")

    async def broadcast(self, payload: dict[str, Any]):
        if not self.clients:
            return
        sym = payload.get("symbol")
        kind = payload.get("type")
        txt = json.dumps(payload, ensure_ascii=False)
        dead = []
        for ws, prefs in list(self.clients.items()):
            primary = prefs.get("symbol")
            group = prefs.get("group", set())
            fut = prefs.get("futures")
            if kind in ("fut_tick", "fut_bidask") and fut != sym:
                continue
            if kind == "bidask" and primary != sym:
                continue
            if kind == "tick" and primary != sym and sym not in group:
                continue
            try:
                await ws.send_str(txt)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.pop(ws, None)

    def logout(self):
        with self.lock:
            if self.api is not None:
                try:
                    self.api.logout()
                except Exception:
                    pass
                self.api = None
                self.ready = False


def make_app(bridge: ShioajiBridge, open_browser: bool) -> web.Application:
    app = web.Application()
    http_session: aiohttp.ClientSession | None = None

    async def on_startup(_app: web.Application):
        nonlocal http_session
        http_session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20))
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, bridge.connect_sync)
        if bridge.ready:
            def _bg_sync():
                try:
                    import update_futures_data
                    with bridge.lock:
                        if bridge.api is not None:
                            res = update_futures_data.sync_all_with_api(bridge.api)
                            print(f"[歷史K線自動同步] {res}", flush=True)
                except Exception as exc:
                    print(f"[歷史K線自動同步失敗] {exc}", flush=True)
            loop.run_in_executor(None, _bg_sync)
        if bridge.ready and open_browser:
            webbrowser.open("http://127.0.0.1:8765/#stock")

    async def on_cleanup(_app: web.Application):
        bridge.logout()
        if http_session is not None:
            await http_session.close()

    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)

    async def handle_index(_request: web.Request) -> web.Response:
        path = os.path.join(PUBLIC_DIR, "index.html")
        with open(path, "r", encoding="utf-8") as f:
            html = f.read()
        return web.Response(
            text=html,
            content_type="text/html",
            charset="utf-8",
            headers={"Cache-Control": "no-store"},
        )

    async def handle_backtest(_request: web.Request) -> web.Response:
        path = os.path.join(PUBLIC_DIR, "backtest.html")
        with open(path, "r", encoding="utf-8") as f:
            html = f.read()
        return web.Response(
            text=html,
            content_type="text/html",
            charset="utf-8",
            headers={"Cache-Control": "no-store"},
        )

    async def handle_backtest_worker(_request: web.Request) -> web.Response:
        path = os.path.join(PUBLIC_DIR, "backtest_worker.js")
        with open(path, "r", encoding="utf-8") as f:
            js = f.read()
        return web.Response(
            text=js,
            content_type="application/javascript",
            charset="utf-8",
            headers={"Cache-Control": "no-store"},
        )

    async def handle_status(_request: web.Request) -> web.Response:
        return web.json_response(
            {
                "ok": bridge.ready,
                "ready": bridge.ready,
                "broker": "Sinopac Shioaji",
                "simulation": bridge.simulation,
                "primary": bridge.primary_sub,
                "groupCount": len(bridge.group_subs),
                "error": bridge.error,
            },
            headers={"Cache-Control": "no-store"},
        )

    async def handle_stock_quote(request: web.Request) -> web.Response:
        sym = str(request.query.get("symbol", "")).strip().upper()
        if not sym:
            return web.json_response({"error": "Missing symbol"}, status=400)
        if not bridge.ready:
            return await proxy_upstream(request)
        loop = asyncio.get_running_loop()
        try:
            entry = await loop.run_in_executor(None, bridge.subscribe_primary_sync, sym)
        except Exception:
            entry = None
        if not entry or not entry.get("price"):
            return await proxy_upstream(request)
        return web.json_response(entry, headers={"Cache-Control": "no-store"})

    async def handle_stock_profile(request: web.Request) -> web.Response:
        sym = str(request.query.get("symbol", "")).strip().upper()
        if not sym:
            return web.json_response({"error": "Missing symbol"}, status=400)
        loop = asyncio.get_running_loop()
        prof = await loop.run_in_executor(None, bridge.get_stock_profile_sync, sym)
        return web.json_response(prof, headers={"Cache-Control": "no-store"})

    async def handle_sector_rankings(request: web.Request) -> web.Response:
        cat = str(request.query.get("cat", "__ALL__")).strip() or "__ALL__"
        loop = asyncio.get_running_loop()
        payload = await loop.run_in_executor(None, bridge.get_sector_rankings_sync, cat)
        return web.json_response(payload, headers={"Cache-Control": "no-store"})

    async def handle_stock_batch(request: web.Request) -> web.Response:
        ex_ch = str(request.query.get("ex_ch", "")).strip()
        if not ex_ch:
            return web.json_response({"quotes": {}}, headers={"Cache-Control": "no-store"})
        if not bridge.ready:
            return await proxy_upstream(request)
        codes = []
        for token in ex_ch.split("|"):
            # ex_ch items look like tse_2330.tw or otc_8069.tw
            part = token.split("_")[-1].split(".")[0].strip().upper()
            if part:
                codes.append(part)
        loop = asyncio.get_running_loop()
        quotes = await loop.run_in_executor(None, bridge.fetch_batch_sync, codes)
        return web.json_response(
            {"quotes": quotes, "source": "永豐 Shioaji"},
            headers={"Cache-Control": "no-store"},
        )

    async def proxy_upstream(request: web.Request) -> web.Response:
        assert http_session is not None
        target = f"{UPSTREAM_ORIGIN}{request.rel_url}"
        try:
            async with http_session.get(target) as resp:
                body = await resp.read()
                ctype = resp.headers.get("Content-Type", "application/json")
                return web.Response(
                    body=body,
                    status=resp.status,
                    headers={"Content-Type": ctype, "Cache-Control": "no-store"},
                )
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=502)

    async def handle_futures_quote(request: web.Request) -> web.Response:
        sym = str(request.query.get("symbol", "TXF")).strip().upper()
        if sym != "TXF" or not bridge.ready:
            return await proxy_upstream(request)
        loop = asyncio.get_running_loop()
        try:
            entry = await loop.run_in_executor(None, bridge.subscribe_futures_sync)
        except Exception:
            entry = None
        if not entry or not entry.get("price"):
            return await proxy_upstream(request)
        return web.json_response(entry, headers={"Cache-Control": "no-store"})

    async def handle_ws(request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=25)
        await ws.prepare(request)
        prefs: dict[str, Any] = {"symbol": bridge.primary_sub, "group": set(), "futures": None}
        bridge.clients[ws] = prefs
        loop = asyncio.get_running_loop()
        try:
            await ws.send_str(
                json.dumps(
                    {"type": "hello", "ready": bridge.ready, "broker": "Sinopac Shioaji"},
                    ensure_ascii=False,
                )
            )
            async for msg in ws:
                if msg.type != aiohttp.WSMsgType.TEXT:
                    continue
                try:
                    data = json.loads(msg.data)
                except Exception:
                    continue
                mtype = data.get("type")
                if mtype == "subscribe_futures":
                    sym = str(data.get("symbol", "TXF")).strip().upper()
                    if sym == "TXF":
                        prefs["futures"] = "TXF"
                        entry = await loop.run_in_executor(None, bridge.subscribe_futures_sync)
                        if entry and entry.get("price"):
                            await ws.send_str(
                                json.dumps(
                                    {
                                        "type": "fut_tick",
                                        "symbol": "TXF",
                                        "contractCode": entry.get("contractCode", "TXFR1"),
                                        "price": entry["price"],
                                        "vol": entry.get("tickVol", 1),
                                        "totalVol": entry.get("volume", 0),
                                        "open": entry.get("open", entry["price"]),
                                        "high": entry.get("high", entry["price"]),
                                        "low": entry.get("low", entry["price"]),
                                        "refPrice": entry.get("refPrice", entry["price"]),
                                        "time": entry.get("time", ""),
                                        "simtrade": False,
                                    },
                                    ensure_ascii=False,
                                )
                            )
                            if entry.get("bids") or entry.get("asks"):
                                await ws.send_str(
                                    json.dumps(
                                        {
                                            "type": "fut_bidask",
                                            "symbol": "TXF",
                                            "bids": entry.get("bids", []),
                                            "asks": entry.get("asks", []),
                                            "time": entry.get("time", ""),
                                        },
                                        ensure_ascii=False,
                                    )
                                )
                elif mtype == "subscribe":
                    sym = str(data.get("symbol", "")).strip().upper()
                    if sym:
                        prefs["symbol"] = sym
                        entry = await loop.run_in_executor(None, bridge.subscribe_primary_sync, sym)
                        if entry and entry.get("price"):
                            await ws.send_str(
                                json.dumps(
                                    {
                                        "type": "tick",
                                        "symbol": sym,
                                        "name": entry["name"],
                                        "exchange": entry["exchange"],
                                        "price": entry["price"],
                                        "vol": entry["tickVol"],
                                        "totalVol": entry["volume"],
                                        "open": entry["open"],
                                        "high": entry["high"],
                                        "low": entry["low"],
                                        "refPrice": entry["refPrice"],
                                        "chg": entry["chg"],
                                        "chgPct": entry["chgPct"],
                                        "time": entry["time"],
                                        "simtrade": False,
                                    },
                                    ensure_ascii=False,
                                )
                            )
                            if entry.get("bids") or entry.get("asks"):
                                await ws.send_str(
                                    json.dumps(
                                        {
                                            "type": "bidask",
                                            "symbol": sym,
                                            "bids": entry.get("bids", []),
                                            "asks": entry.get("asks", []),
                                            "time": entry["time"],
                                        },
                                        ensure_ascii=False,
                                    )
                                )
                elif mtype == "subscribe_group":
                    codes = [str(c).strip().upper() for c in (data.get("codes") or []) if str(c).strip()]
                    prefs["group"] = set(codes[:MAX_GROUP_SUBS])
                    await loop.run_in_executor(None, bridge.subscribe_group_sync, codes)
        finally:
            bridge.clients.pop(ws, None)
        return ws

    def make_static_handler(filename: str, content_type: str):
        async def _handler(_request: web.Request) -> web.Response:
            path = os.path.join(PUBLIC_DIR, filename)
            with open(path, "rb") as f:
                return web.Response(body=f.read(), content_type=content_type, headers={"Cache-Control": "public, max-age=3600"})
        return _handler

    async def handle_sync_futures(_request: web.Request) -> web.Response:
        if not bridge.ready or bridge.api is None:
            return web.json_response({"ok": False, "error": "Shioaji 尚未連線就緒"}, status=503)
        loop = asyncio.get_running_loop()
        def _do_sync():
            import update_futures_data
            with bridge.lock:
                return update_futures_data.sync_all_with_api(bridge.api)
        try:
            res = await loop.run_in_executor(None, _do_sync)
            return web.json_response(res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    app.router.add_get("/", handle_index)
    app.router.add_get("/backtest", handle_backtest)
    app.router.add_get("/backtest.html", handle_backtest)
    app.router.add_get("/backtest_worker.js", handle_backtest_worker)
    app.router.add_get("/favicon.ico", make_static_handler("favicon.ico", "image/x-icon"))
    app.router.add_get("/app_icon.png", make_static_handler("app_icon.png", "image/png"))
    app.router.add_get("/api/bridge-status", handle_status)
    app.router.add_get("/api/sync-futures", handle_sync_futures)
    app.router.add_get("/api/stock-quote", handle_stock_quote)
    app.router.add_get("/api/stock-profile", handle_stock_profile)
    app.router.add_get("/api/stock-batch", handle_stock_batch)
    app.router.add_get("/api/sector-rankings", handle_sector_rankings)
    app.router.add_get("/api/stock-history", proxy_upstream)
    app.router.add_get("/api/history", proxy_upstream)
    app.router.add_get("/api/quote", handle_futures_quote)
    app.router.add_get("/api/intraday", proxy_upstream)
    app.router.add_get("/ws", handle_ws)
    app.router.add_static("/data/", path=os.path.join(PUBLIC_DIR, "data"), show_index=False)
    return app


def _check_existing_bridge(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/bridge-status", timeout=1.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data.get("broker") == "Sinopac Shioaji"
    except Exception:
        return False


def main():
    parser = argparse.ArgumentParser(description="永豐金 Shioaji 本機極速即時報價橋接伺服器")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true", help="啟動後不自動開啟瀏覽器")
    parser.add_argument("--sim", action="store_true", help="改用模擬環境 (simulation=True)")
    args = parser.parse_args()

    if _check_existing_bridge(args.port):
        print(f"偵測到永豐 Shioaji 橋接伺服器已在運作中：http://127.0.0.1:{args.port}/#stock", flush=True)
        if not args.no_browser:
            webbrowser.open(f"http://127.0.0.1:{args.port}/#stock")
        return

    print("正在登入永豐金 Shioaji 並啟動極速即時看盤伺服器，請保持此視窗開啟...", flush=True)
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    bridge = ShioajiBridge(loop=loop, simulation=args.sim)
    app = make_app(bridge, open_browser=not args.no_browser)
    print(f"=== 啟動永豐 Shioaji 即時橋接伺服器：http://127.0.0.1:{args.port}/#stock ===", flush=True)
    web.run_app(app, host="127.0.0.1", port=args.port, loop=loop, print=None)


if __name__ == "__main__":
    main()
