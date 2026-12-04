"""
永豐金證券 Shioaji API — 台股即時 Tick / 五檔 / 快照實測與模擬驗證工具
執行方式：雙擊桌面「點我測試永豐即時報價.bat」
測試過程紀錄於 scripts/shioaji_test.log（絕不記錄 API Key / Secret Key）。
"""

from __future__ import annotations

import json
import os
import queue
import threading
import time
import tkinter as tk
from datetime import datetime, timedelta, timezone
from tkinter import messagebox, scrolledtext

import shioaji as sj

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(BASE_DIR, "scripts")
LOG_OUT = os.path.join(SCRIPTS_DIR, "shioaji_test.log")
KEYS_FILE = os.path.join(SCRIPTS_DIR, "shioaji_keys.json")

os.makedirs(SCRIPTS_DIR, exist_ok=True)


class ShioajiTesterApp:
    """Tkinter GUI for verifying SinoPac Shioaji API login, quotes, ticks, and simulation order."""

    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title("永豐金 Shioaji — 台股即時 Tick／五檔測試工具")
        self.root.geometry("760x620")
        self.root.configure(bg="#0f172a")
        self.root.lift()
        self.root.attributes("-topmost", True)
        self.root.after(600, lambda: self.root.attributes("-topmost", False))

        self.msg_queue: queue.Queue = queue.Queue()
        self.stop_event = threading.Event()
        self.worker: threading.Thread | None = None
        self.api: sj.Shioaji | None = None
        self.tick_hits = 0
        self.bidask_hits = 0
        self.latest_tick_text = ""

        self.log_file = open(LOG_OUT, "w", encoding="utf-8")
        self._build_ui()
        self._load_saved_keys()
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.root.after(80, self.poll_queue)

    def _build_ui(self):
        frm = tk.Frame(self.root, bg="#0f172a", padx=16, pady=14)
        frm.pack(fill="both", expand=True)

        tk.Label(
            frm,
            text="永豐金證券 Shioaji API — 台股即時報價 / 五檔 / 模擬測試驗證",
            fg="#f8fafc",
            bg="#0f172a",
            font=("Microsoft JhengHei UI", 11, "bold"),
        ).pack(anchor="w")

        tk.Label(
            frm,
            text="提醒：若尚未取得金鑰，請先至永豐金「簽署中心」簽署 API 同意書，再到「API 管理」新增 API Key 與 Secret Key。",
            fg="#94a3b8",
            bg="#0f172a",
            font=("Microsoft JhengHei UI", 9),
        ).pack(anchor="w", pady=(2, 10))

        mode_row = tk.Frame(frm, bg="#0f172a")
        mode_row.pack(fill="x", pady=(0, 8))
        tk.Label(mode_row, text="連線環境：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).pack(
            side="left"
        )
        self.var_sim = tk.BooleanVar(value=True)
        tk.Radiobutton(
            mode_row,
            text="模擬環境 (simulation=True，初次申請／模擬測試用)",
            variable=self.var_sim,
            value=True,
            bg="#0f172a",
            fg="#fde047",
            selectcolor="#1e293b",
            activebackground="#0f172a",
            activeforeground="#fde047",
            font=("Microsoft JhengHei UI", 9, "bold"),
        ).pack(side="left", padx=(6, 14))
        tk.Radiobutton(
            mode_row,
            text="正式環境 (simulation=False，正式盤中極速報價)",
            variable=self.var_sim,
            value=False,
            bg="#0f172a",
            fg="#38bdf8",
            selectcolor="#1e293b",
            activebackground="#0f172a",
            activeforeground="#38bdf8",
            font=("Microsoft JhengHei UI", 9, "bold"),
        ).pack(side="left")

        grid = tk.Frame(frm, bg="#0f172a")
        grid.pack(fill="x", pady=(0, 6))

        tk.Label(grid, text="API Key：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).grid(
            row=0, column=0, sticky="w", pady=4
        )
        self.ent_api_key = tk.Entry(grid, width=46, font=("Consolas", 10))
        self.ent_api_key.grid(row=0, column=1, sticky="w", padx=6, pady=4)

        tk.Label(grid, text="Secret Key：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).grid(
            row=1, column=0, sticky="w", pady=4
        )
        self.ent_secret_key = tk.Entry(grid, width=46, show="*", font=("Consolas", 10))
        self.ent_secret_key.grid(row=1, column=1, sticky="w", padx=6, pady=4)

        self.var_show_secret = tk.BooleanVar(value=False)
        tk.Checkbutton(
            grid,
            text="顯示",
            variable=self.var_show_secret,
            command=self._toggle_secret,
            bg="#0f172a",
            fg="#cbd5e1",
            selectcolor="#1e293b",
            activebackground="#0f172a",
            font=("Microsoft JhengHei UI", 9),
        ).grid(row=1, column=2, sticky="w", padx=4)

        tk.Label(grid, text="測試股票：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).grid(
            row=2, column=0, sticky="w", pady=4
        )
        self.ent_syms = tk.Entry(grid, width=46, font=("Consolas", 10))
        self.ent_syms.insert(0, "2330,0050,2317")
        self.ent_syms.grid(row=2, column=1, sticky="w", padx=6, pady=4)

        self.var_save_keys = tk.BooleanVar(value=False)
        tk.Checkbutton(
            frm,
            text="記住 Key 於本機 scripts/shioaji_keys.json（已加入 .gitignore，不會上傳）",
            variable=self.var_save_keys,
            bg="#0f172a",
            fg="#94a3b8",
            selectcolor="#1e293b",
            activebackground="#0f172a",
            font=("Microsoft JhengHei UI", 9),
        ).pack(anchor="w", pady=(0, 8))

        btn_row = tk.Frame(frm, bg="#0f172a")
        btn_row.pack(fill="x", pady=(2, 8))

        self.btn_quote = tk.Button(
            btn_row,
            text="1. 登入並實測快照 / 歷史Tick / 即時訂閱",
            command=self.on_start_quote,
            bg="#0284c7",
            fg="#ffffff",
            font=("Microsoft JhengHei UI", 10, "bold"),
            padx=12,
            pady=6,
            relief="flat",
            cursor="hand2",
        )
        self.btn_quote.pack(side="left", padx=(0, 8))

        self.btn_sim_order = tk.Button(
            btn_row,
            text="2. 送 1 筆模擬驗證單 (開通正式權限用)",
            command=self.on_start_sim_order,
            bg="#0f766e",
            fg="#ffffff",
            font=("Microsoft JhengHei UI", 10, "bold"),
            padx=12,
            pady=6,
            relief="flat",
            cursor="hand2",
        )
        self.btn_sim_order.pack(side="left", padx=(0, 8))

        self.btn_stop = tk.Button(
            btn_row,
            text="停止 / 登出",
            command=self.on_stop,
            bg="#475569",
            fg="#ffffff",
            font=("Microsoft JhengHei UI", 10, "bold"),
            padx=12,
            pady=6,
            relief="flat",
            cursor="hand2",
            state="disabled",
        )
        self.btn_stop.pack(side="left")

        self.lbl_status = tk.Label(
            frm,
            text="狀態：待命中（輸入 API Key 與 Secret Key 後即可開始測試）",
            fg="#93c5fd",
            bg="#0f172a",
            font=("Microsoft JhengHei UI", 10, "bold"),
        )
        self.lbl_status.pack(anchor="w", pady=(2, 4))

        self.lbl_live_bar = tk.Label(
            frm,
            text="即時數據：尚未連線",
            fg="#e2e8f0",
            bg="#1e293b",
            anchor="w",
            padx=10,
            pady=5,
            font=("Consolas", 10, "bold"),
        )
        self.lbl_live_bar.pack(fill="x", pady=(0, 6))

        self.txt_log = scrolledtext.ScrolledText(
            frm,
            height=17,
            bg="#020617",
            fg="#cbd5e1",
            font=("Consolas", 9),
            insertbackground="#ffffff",
        )
        self.txt_log.pack(fill="both", expand=True)

    def _toggle_secret(self):
        self.ent_secret_key.config(show="" if self.var_show_secret.get() else "*")

    def _load_saved_keys(self):
        if not os.path.exists(KEYS_FILE):
            return
        try:
            with open(KEYS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if data.get("api_key"):
                self.ent_api_key.insert(0, data["api_key"])
            if data.get("secret_key"):
                self.ent_secret_key.insert(0, data["secret_key"])
            self.var_save_keys.set(True)
        except Exception:
            pass

    def _save_keys_if_checked(self, api_key: str, secret_key: str):
        if self.var_save_keys.get():
            try:
                with open(KEYS_FILE, "w", encoding="utf-8") as f:
                    json.dump({"api_key": api_key, "secret_key": secret_key}, f, ensure_ascii=False, indent=2)
            except Exception as e:
                self.emit_log(f"[提醒] 無法儲存本機金鑰檔：{e}")

    def emit_log(self, msg: str):
        ts = datetime.now().strftime("%H:%M:%S")
        self.msg_queue.put(("log", f"[{ts}] {msg}"))

    def emit_status(self, text: str, color: str = "#93c5fd"):
        self.msg_queue.put(("status", (text, color)))

    def emit_live(self, text: str):
        self.msg_queue.put(("live", text))

    def poll_queue(self):
        while not self.msg_queue.empty():
            kind, payload = self.msg_queue.get_nowait()
            if kind == "log":
                self.txt_log.insert("end", payload + "\n")
                self.txt_log.see("end")
                try:
                    self.log_file.write(payload + "\n")
                    self.log_file.flush()
                except Exception:
                    pass
            elif kind == "status":
                text, color = payload
                self.lbl_status.config(text=text, fg=color)
            elif kind == "live":
                self.lbl_live_bar.config(text=payload)
            elif kind == "done":
                self.btn_quote.config(state="normal")
                self.btn_sim_order.config(state="normal")
                self.btn_stop.config(state="disabled")
        self.root.after(80, self.poll_queue)

    def _validate_inputs(self):
        api_key = self.ent_api_key.get().strip()
        secret_key = self.ent_secret_key.get().strip()
        syms = [s.strip() for s in self.ent_syms.get().split(",") if s.strip()]
        if not api_key or not secret_key:
            messagebox.showwarning("缺少金鑰", "請先輸入永豐金 API Key 與 Secret Key")
            return None
        if not syms:
            syms = ["2330"]
        self._save_keys_if_checked(api_key, secret_key)
        return api_key, secret_key, syms

    def _lock_buttons(self):
        self.btn_quote.config(state="disabled")
        self.btn_sim_order.config(state="disabled")
        self.btn_stop.config(state="normal")

    def on_start_quote(self):
        if self.worker and self.worker.is_alive():
            return
        vals = self._validate_inputs()
        if not vals:
            return
        api_key, secret_key, syms = vals
        is_sim = bool(self.var_sim.get())

        self.stop_event.clear()
        self.tick_hits = 0
        self.bidask_hits = 0
        self.latest_tick_text = ""
        self._lock_buttons()
        self.emit_status(
            f"狀態：連線登入中（{'模擬環境' if is_sim else '正式環境'}）...",
            "#fde047",
        )
        self.worker = threading.Thread(
            target=self._run_quote_worker,
            args=(api_key, secret_key, syms, is_sim),
            daemon=True,
        )
        self.worker.start()

    def on_start_sim_order(self):
        if self.worker and self.worker.is_alive():
            return
        if not self.var_sim.get():
            messagebox.showerror("安全保護", "此按鈕僅限「模擬環境 (simulation=True)」使用，請先切換為模擬環境再送驗證單。")
            return
        vals = self._validate_inputs()
        if not vals:
            return
        api_key, secret_key, syms = vals
        self.stop_event.clear()
        self._lock_buttons()
        self.emit_status("狀態：登入模擬環境並送出 1 筆測試單...", "#fde047")
        self.worker = threading.Thread(
            target=self._run_sim_order_worker,
            args=(api_key, secret_key, syms[0]),
            daemon=True,
        )
        self.worker.start()

    def on_stop(self):
        self.stop_event.set()
        self.emit_status("狀態：正在停止連線並登出...", "#cbd5e1")

    def _safe_logout(self):
        if self.api is not None:
            try:
                self.api.logout()
                self.emit_log("已正常登出 Shioaji。")
            except Exception as e:
                self.emit_log(f"[登出訊息] {e}")
            finally:
                self.api = None

    def _resolve_contracts(self, api: sj.Shioaji, syms: list[str]):
        contracts = []
        for sym in syms:
            c = api.Contracts.Stocks.get(sym)
            if c is None:
                try:
                    c = api.Contracts.Stocks[sym]
                except Exception:
                    c = None
            if c is None:
                self.emit_log(f"[提醒] 找不到股票代碼合約：{sym}")
            else:
                contracts.append(c)
                self.emit_log(f"[合約] {c.code} {c.name} ({c.exchange}) 參考價={c.reference}")
        return contracts

    def _run_quote_worker(self, api_key: str, secret_key: str, syms: list[str], is_sim: bool):
        try:
            self.emit_log(f"=== 啟動 Shioaji ({'模擬環境' if is_sim else '正式環境'}) | v{sj.__version__} ===")
            api = sj.Shioaji(simulation=is_sim)
            self.api = api

            accounts = api.login(api_key=api_key, secret_key=secret_key, subscribe_trade=False)
            self.emit_log(f"登入成功！共 {len(accounts)} 個帳戶：")
            for acc in accounts:
                signed = getattr(acc, "signed", None)
                self.emit_log(f"  - {type(acc).__name__} | signed={signed} | {acc}")

            contracts = self._resolve_contracts(api, syms)
            if not contracts:
                self.emit_status("狀態：❌ 找不到有效股票合約", "#f87171")
                return

            @api.on_tick_stk_v1()
            def on_tick(exchange, tick):
                self.tick_hits += 1
                self.latest_tick_text = (
                    f"{tick.code} 現價={tick.close} 單量={tick.volume} 總量={tick.total_volume} ({tick.time})"
                )
                self.emit_live(f"Tick#{self.tick_hits} BidAsk#{self.bidask_hits} | {self.latest_tick_text}")
                if self.tick_hits <= 25:
                    self.emit_log(
                        f"[即時Tick] {tick.code} t={tick.time} 成交={tick.close} 單量={tick.volume} 總量={tick.total_volume} 模擬盤={tick.simtrade}"
                    )

            @api.on_bidask_stk_v1()
            def on_bidask(exchange, bidask):
                self.bidask_hits += 1
                b1 = bidask.bid_price[0] if bidask.bid_price else "-"
                bv1 = bidask.bid_volume[0] if bidask.bid_volume else "-"
                a1 = bidask.ask_price[0] if bidask.ask_price else "-"
                av1 = bidask.ask_volume[0] if bidask.ask_volume else "-"
                self.emit_live(
                    f"Tick#{self.tick_hits} BidAsk#{self.bidask_hits} | {bidask.code} 買1={b1}({bv1}) 賣1={a1}({av1}) | {self.latest_tick_text}"
                )
                if self.bidask_hits <= 12:
                    self.emit_log(
                        f"[即時五檔] {bidask.code} t={bidask.time} 買1={b1}({bv1}) / 賣1={a1}({av1})"
                    )

            try:
                snaps = api.snapshots(contracts)
                self.emit_log(f"--- 快照驗證 (snapshots 共 {len(snaps)} 檔，休市期間亦應有最後收盤/五檔) ---")
                for s in snaps:
                    self.emit_log(
                        f"[快照] {s.code} 現/收={s.close} 漲跌={s.change_price}({s.change_rate}%) 買={s.buy_price}({s.buy_volume}) 賣={s.sell_price}({s.sell_volume}) 總量={s.total_volume}"
                    )
            except Exception as e:
                self.emit_log(f"[快照錯誤] {e}")

            try:
                c0 = contracts[0]
                ticks_found = None
                for offset in range(5):
                    d_str = (datetime.now() - timedelta(days=offset)).strftime("%Y-%m-%d")
                    t_res = api.ticks(
                        contract=c0,
                        date=d_str,
                        query_type=sj.TicksQueryType.LastCount,
                        last_cnt=5,
                    )
                    if getattr(t_res, "ts", None):
                        ticks_found = (d_str, t_res)
                        break
                if ticks_found:
                    d_str, t_res = ticks_found
                    self.emit_log(f"--- 歷史逐筆驗證 ({c0.code} 最近交易日 {d_str} 末 {len(t_res.close)} 筆) ---")
                    for ts, px, vol in zip(t_res.ts, t_res.close, t_res.volume):
                        dt_s = datetime.fromtimestamp(ts / 1e9, timezone.utc).strftime("%H:%M:%S")
                        self.emit_log(f"  [歷史Tick] {dt_s} 價={px} 量={vol}")
                else:
                    self.emit_log(f"[歷史Tick] 近 5 日無 {c0.code} 逐筆紀錄")
            except Exception as e:
                self.emit_log(f"[歷史Tick查詢訊息] {e}")

            self.emit_log("--- 訂閱即時 Tick + 五檔串流中（按「停止 / 登出」結束）---")
            for c in contracts:
                api.subscribe(c, quote_type=sj.QuoteType.Tick, version=sj.QuoteVersion.v1)
                api.subscribe(c, quote_type=sj.QuoteType.BidAsk, version=sj.QuoteVersion.v1)

            self.emit_status(
                "狀態：✅ Shioaji 登入與報價通道成功（平日盤中 09:00–13:30 會有即時 Tick/五檔持續湧入）",
                "#4ade80",
            )
            while not self.stop_event.is_set():
                time.sleep(0.25)
        except Exception as e:
            self.emit_log(f"[錯誤] {type(e).__name__}: {e}")
            self.emit_status(f"狀態：❌ 發生錯誤：{e}", "#f87171")
        finally:
            self._safe_logout()
            self.msg_queue.put(("done", None))

    def _run_sim_order_worker(self, api_key: str, secret_key: str, sym: str):
        try:
            self.emit_log(f"=== 啟動模擬下單驗證 ({sym}) ===")
            api = sj.Shioaji(simulation=True)
            self.api = api
            accounts = api.login(api_key=api_key, secret_key=secret_key, subscribe_trade=True)
            for acc in accounts:
                self.emit_log(f"  - {type(acc).__name__} | signed={getattr(acc, 'signed', None)}")

            if not getattr(api, "stock_account", None):
                self.emit_log("❌ 找不到證券帳戶 (stock_account)，請確認已簽署證券 API 同意書。")
                self.emit_status("狀態：❌ 找不到證券帳戶 (stock_account)", "#f87171")
                return

            contract = api.Contracts.Stocks.get(sym)
            if contract is None:
                self.emit_status(f"狀態：❌ 找不到股票合約 {sym}", "#f87171")
                return

            price = float(getattr(contract, "limit_down", 0) or getattr(contract, "reference", 0) or 100.0)
            try:
                snaps = api.snapshots([contract])
                if snaps and snaps[0].close:
                    price = float(snaps[0].close)
            except Exception:
                pass

            order = api.Order(
                price=price,
                quantity=1,
                action=sj.Action.Buy,
                price_type=sj.StockPriceType.LMT,
                order_type=sj.OrderType.ROD,
                order_cond=sj.StockOrderCond.Cash,
                order_lot=sj.StockOrderLot.Common,
                account=api.stock_account,
            )
            self.emit_log(f"送出模擬限價單：{contract.code} {contract.name} 買進 1 張 @ {price}")
            trade = api.place_order(contract, order)
            self.emit_log(f"模擬委託回報：{trade}")
            time.sleep(2.0)
            self.emit_status("狀態：✅ 已送出 1 筆模擬驗證單，可至永豐 API 管理查詢開通進度", "#4ade80")
        except Exception as e:
            self.emit_log(f"[模擬下單錯誤] {type(e).__name__}: {e}")
            self.emit_status(f"狀態：❌ 模擬下單失敗：{e}", "#f87171")
        finally:
            self._safe_logout()
            self.msg_queue.put(("done", None))

    def on_close(self):
        self.stop_event.set()
        self._safe_logout()
        try:
            self.log_file.close()
        except Exception:
            pass
        self.root.destroy()


def main():
    root = tk.Tk()
    ShioajiTesterApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
