"""
群益 API (SKCOM.dll) — 實測期貨帳號是否具備台股現貨 (2330/0050/8069) 即時報價、五檔、逐筆與 5 分 K 權限
執行方式：雙擊桌面「點我測試群益抓股票報價.bat」
結果同時記錄於 scripts/stock_quote_test.log（絕不記錄帳號密碼）。
"""

import os
import sys
import time
import tkinter as tk
from datetime import datetime
from tkinter import messagebox, scrolledtext

import comtypes
import comtypes.client
import pythoncom

comtypes._check_version = lambda *a, **kw: None

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(BASE_DIR, "scripts")
LOG_OUT = os.path.join(SCRIPTS_DIR, "stock_quote_test.log")
SKLOG_DIR = r"C:\CapitalAPI\Log"
DLL_PATH = r"C:\CapitalAPI\x64\SKCOM.dll"

os.makedirs(SCRIPTS_DIR, exist_ok=True)
os.makedirs(SKLOG_DIR, exist_ok=True)


class StockQuoteTesterApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title("群益 API — 台股現貨報價權限實測")
        self.root.geometry("680x520")
        self.root.configure(bg="#0f172a")
        self.root.lift()
        self.root.attributes("-topmost", True)
        self.root.after(600, lambda: self.root.attributes("-topmost", False))

        self.stocks_ready = False
        self.running_tests = False
        self.started_at = 0.0
        self.stock_quote_hits = 0
        self.stock_best5_hits = 0
        self.stock_tick_hits = 0
        self.stock_kline_hits = 0
        self.tx00_tick_hits = 0
        self.stock_list_hits = 0
        self.verdict_reported = False

        self.log_file = open(LOG_OUT, "w", encoding="utf-8")

        frm = tk.Frame(root, bg="#0f172a", padx=16, pady=14)
        frm.pack(fill="both", expand=True)

        tk.Label(
            frm,
            text="群益 API — 測試期貨帳號能否抓取台股即時報價／五檔／逐筆",
            fg="#e2e8f0",
            bg="#0f172a",
            font=("Microsoft JhengHei UI", 10, "bold"),
        ).pack(anchor="w", pady=(0, 8))

        grid = tk.Frame(frm, bg="#0f172a")
        grid.pack(fill="x", pady=(0, 8))

        tk.Label(grid, text="身分證字號：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).grid(
            row=0, column=0, sticky="w", pady=4
        )
        self.ent_user = tk.Entry(grid, width=24, font=("Consolas", 11))
        self.ent_user.grid(row=0, column=1, sticky="w", padx=6, pady=4)

        tk.Label(grid, text="登入密碼：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).grid(
            row=1, column=0, sticky="w", pady=4
        )
        self.ent_pass = tk.Entry(grid, width=24, show="*", font=("Consolas", 11))
        self.ent_pass.grid(row=1, column=1, sticky="w", padx=6, pady=4)

        tk.Label(grid, text="測試股票：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).grid(
            row=2, column=0, sticky="w", pady=4
        )
        self.ent_syms = tk.Entry(grid, width=24, font=("Consolas", 11))
        self.ent_syms.insert(0, "2330,0050,8069")
        self.ent_syms.grid(row=2, column=1, sticky="w", padx=6, pady=4)

        btn_row = tk.Frame(frm, bg="#0f172a")
        btn_row.pack(fill="x", pady=(4, 8))
        self.btn_start = tk.Button(
            btn_row,
            text="登入並實測台股＋TX00 即時報價",
            command=self.on_start,
            bg="#0284c7",
            fg="#ffffff",
            font=("Microsoft JhengHei UI", 10, "bold"),
            padx=14,
            pady=6,
            relief="flat",
            cursor="hand2",
        )
        self.btn_start.pack(side="left")

        self.lbl_verdict = tk.Label(
            frm,
            text="狀態：等待登入測試...",
            fg="#93c5fd",
            bg="#0f172a",
            font=("Microsoft JhengHei UI", 10, "bold"),
        )
        self.lbl_verdict.pack(anchor="w", pady=(2, 6))

        self.txt_log = scrolledtext.ScrolledText(
            frm,
            height=16,
            bg="#020617",
            fg="#cbd5e1",
            font=("Consolas", 9),
            insertbackground="#ffffff",
        )
        self.txt_log.pack(fill="both", expand=True)

        self.init_com()
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.root.after(40, self.tick)

    def log(self, msg: str):
        ts = datetime.now().strftime("%H:%M:%S")
        line = f"[{ts}] {msg}"
        self.txt_log.insert("end", line + "\n")
        self.txt_log.see("end")
        self.log_file.write(line + "\n")
        self.log_file.flush()

    def init_com(self):
        pythoncom.CoInitialize()
        sk = comtypes.client.GetModule(DLL_PATH)
        self.sk = sk
        self.center = comtypes.client.CreateObject(sk.SKCenterLib, interface=sk.ISKCenterLib)
        self.reply = comtypes.client.CreateObject(sk.SKReplyLib, interface=sk.ISKReplyLib)
        self.quote = comtypes.client.CreateObject(sk.SKQuoteLib, interface=sk.ISKQuoteLib)
        self.center.SKCenterLib_SetLogPath(SKLOG_DIR)

        app = self

        class ReplyEvents:
            def OnReplyMessage(self, bstrUserID, bstrMessages):
                try:
                    app.log(f"[公告] {bstrMessages}")
                except Exception:
                    pass
                return -1

        class QuoteEvents:
            def OnConnection(self, nKind, nCode):
                try:
                    k_msg = app.center.SKCenterLib_GetReturnCodeMessage(nKind)
                    c_msg = app.center.SKCenterLib_GetReturnCodeMessage(nCode)
                    app.log(f"[連線] nKind={nKind} ({k_msg}), nCode={nCode} ({c_msg})")
                    if nKind == 3003:
                        app.stocks_ready = True
                    elif nKind == 3002:
                        app.stocks_ready = False
                except Exception as e:
                    app.log(f"[OnConnection 錯誤] {e}")

            def OnNotifyStockList(self, sMarketNo, bstrStockData):
                try:
                    if int(sMarketNo) in (0, 1) and bstrStockData:
                        app.stock_list_hits += 1
                        if app.stock_list_hits <= 2:
                            app.log(f"[商品清單 market={sMarketNo}] 收到資料樣本：{str(bstrStockData)[:80]}...")
                except Exception as e:
                    app.log(f"[OnNotifyStockList 錯誤] {e}")

            def OnNotifyQuoteLONG(self, sMarketNo, nStockIdx):
                try:
                    st_empty = app.sk.SKSTOCKLONG()
                    st, ret = app.quote.SKQuoteLib_GetStockByIndexLONG(sMarketNo, nStockIdx, st_empty)
                    if ret == 0:
                        dec = 10 ** max(0, int(st.sDecimal))
                        price = st.nClose / dec
                        bid = st.nBid / dec
                        ask = st.nAsk / dec
                        sno = str(st.bstrStockNo).strip()
                        sname = str(st.bstrStockName).strip()
                        if int(sMarketNo) in (0, 1):
                            app.stock_quote_hits += 1
                            if app.stock_quote_hits <= 12:
                                app.log(f"[台股報價 m={sMarketNo}] {sno} {sname}: 現價={price} 買={bid}({st.nBc}) 賣={ask}({st.nAc}) 量={st.nTQty}")
                        else:
                            app.tx00_tick_hits += 1
                            if app.tx00_tick_hits <= 5:
                                app.log(f"[期貨報價 m={sMarketNo}] {sno} {sname}: 現價={price} 量={st.nTQty}")
                except Exception as e:
                    app.log(f"[OnNotifyQuoteLONG 錯誤] {e}")

            def OnNotifyBest5LONG(self, sMarketNo, nStockIdx, *args):
                try:
                    if int(sMarketNo) in (0, 1):
                        app.stock_best5_hits += 1
                        if app.stock_best5_hits <= 6:
                            b1, bq1 = args[0], args[1]
                            a1, aq1 = args[12], args[13]
                            app.log(f"[台股五檔 m={sMarketNo} idx={nStockIdx}] 買1raw={b1}({bq1}) 賣1raw={a1}({aq1})")
                except Exception as e:
                    app.log(f"[OnNotifyBest5LONG 錯誤] {e}")

            def OnNotifyHistoryTicksLONG(self, sMarketNo, nStockIdx, nPtr, nDate, nTimehms, nTimemillismicros, nBid, nAsk, nClose, nQty, nSimulate):
                try:
                    if int(sMarketNo) in (0, 1):
                        app.stock_tick_hits += 1
                        if app.stock_tick_hits <= 5:
                            app.log(f"[台股歷史Tick m={sMarketNo}] t={nTimehms:06d} close_raw={nClose} qty={nQty}")
                except Exception:
                    pass

            def OnNotifyTicksLONG(self, sMarketNo, nStockIdx, nPtr, nDate, nTimehms, nTimemillismicros, nBid, nAsk, nClose, nQty, nSimulate):
                try:
                    if int(sMarketNo) in (0, 1):
                        app.stock_tick_hits += 1
                        if app.stock_tick_hits <= 5:
                            app.log(f"[台股即時Tick m={sMarketNo}] t={nTimehms:06d} close_raw={nClose} qty={nQty}")
                    elif int(sMarketNo) == 2:
                        app.tx00_tick_hits += 1
                        if app.tx00_tick_hits <= 5:
                            app.log(f"[期貨即時Tick m={sMarketNo}] t={nTimehms:06d} close_raw={nClose} qty={nQty}")
                except Exception:
                    pass

            def OnNotifyKLineData(self, bstrStockNo, bstrData):
                try:
                    if str(bstrStockNo).strip() != "TX00" and bstrData:
                        app.stock_kline_hits += 1
                        if app.stock_kline_hits <= 4:
                            app.log(f"[台股5分K {bstrStockNo}] {str(bstrData).strip()}")
                except Exception:
                    pass

        self._reply_sink = comtypes.client.GetEvents(self.reply, ReplyEvents())
        self._quote_sink = comtypes.client.GetEvents(self.quote, QuoteEvents())
        self.log("SKCOM.dll 初始化完成，請輸入帳密後開始實測。")

    def on_start(self):
        uid = self.ent_user.get().strip().upper()
        pwd = self.ent_pass.get()
        if not uid or not pwd:
            messagebox.showwarning("提示", "請輸入群益身分證字號與密碼")
            return

        self.btn_start.config(state="disabled")
        self.stocks_ready = False
        self.running_tests = False
        self.verdict_reported = False
        self.stock_quote_hits = 0
        self.stock_best5_hits = 0
        self.stock_tick_hits = 0
        self.stock_kline_hits = 0
        self.tx00_tick_hits = 0
        self.stock_list_hits = 0

        self.log("正在登入群益帳號...")
        code = self.center.SKCenterLib_Login(uid, pwd)
        self.ent_pass.delete(0, "end")
        msg = self.center.SKCenterLib_GetReturnCodeMessage(code)
        self.log(f"SKCenterLib_Login 回傳：{code} ({msg})")
        if code not in (0, 2003):
            messagebox.showerror("登入失敗", f"錯誤代碼 {code}：{msg}")
            self.btn_start.config(state="normal")
            return

        self.lbl_verdict.config(text="狀態：等待報價連線就緒 (3003)...", fg="#fbbf24")
        q_code = self.quote.SKQuoteLib_EnterMonitorLONG()
        self.log(f"EnterMonitorLONG 回傳：{q_code} ({self.center.SKCenterLib_GetReturnCodeMessage(q_code)})")
        self.started_at = time.time()

    def trigger_stock_tests(self):
        self.running_tests = True
        self.started_at = time.time()
        syms_raw = self.ent_syms.get().strip() or "2330,0050,8069"
        first_sym = syms_raw.split(",")[0].strip()

        self.log("=== 開始測試台股現貨與 TX00 權限 ===")
        r_list = self.quote.SKQuoteLib_RequestStockList(0)
        self.log(f"RequestStockList(0 上市) 回傳：{r_list} ({self.center.SKCenterLib_GetReturnCodeMessage(r_list)})")

        page, r_stk = self.quote.SKQuoteLib_RequestStocks(-1, f"{syms_raw},TX00")
        self.log(f"RequestStocks(-1, '{syms_raw},TX00') 回傳：page={page}, code={r_stk} ({self.center.SKCenterLib_GetReturnCodeMessage(r_stk)})")

        t_page, r_tk = self.quote.SKQuoteLib_RequestTicks(-1, first_sym)
        self.log(f"RequestTicks(-1, '{first_sym}') 回傳：page={t_page}, code={r_tk} ({self.center.SKCenterLib_GetReturnCodeMessage(r_tk)})")

        t2_page, r_tx = self.quote.SKQuoteLib_RequestTicks(-1, "TX00")
        self.log(f"RequestTicks(-1, 'TX00') 回傳：page={t2_page}, code={r_tx} ({self.center.SKCenterLib_GetReturnCodeMessage(r_tx)})")

        r_kl = self.quote.SKQuoteLib_RequestKLineAM(first_sym, 0, 1, 0)
        self.log(f"RequestKLineAM('{first_sym}', 0, 1, 0) 回傳：{r_kl} ({self.center.SKCenterLib_GetReturnCodeMessage(r_kl)})")

    def tick(self):
        try:
            pythoncom.PumpWaitingMessages()
            if self.stocks_ready and not self.running_tests:
                self.trigger_stock_tests()

            if self.running_tests and not self.verdict_reported:
                elapsed = time.time() - self.started_at
                if elapsed >= 8.0:
                    self.verdict_reported = True
                    self.log("\n================ 實測結論 ================")
                    self.log(
                        f"台股清單={self.stock_list_hits}, 台股報價={self.stock_quote_hits}, "
                        f"台股五檔={self.stock_best5_hits}, 台股Tick={self.stock_tick_hits}, "
                        f"台股5分K={self.stock_kline_hits}, 期貨TX00={self.tx00_tick_hits}"
                    )
                    if self.stock_quote_hits > 0 or self.stock_tick_hits > 0:
                        self.lbl_verdict.config(
                            text="✅ 成功！您的群益期貨帳號可直接抓台股現貨報價／五檔／Tick！",
                            fg="#4ade80",
                        )
                        self.log("結論：✅ 您的帳號具備台股現貨報價權限，可直接為您做成逐筆即時橋接！")
                    else:
                        self.lbl_verdict.config(
                            text="❌ 純期貨帳號未放行台股現貨報價（僅有 TX00 期貨權限）",
                            fg="#f87171",
                        )
                        self.log("結論：❌ 未收到台股現貨資料（純期貨帳號未開通證券現貨報價權限）。建議改用 Fugle / 永豐 Shioaji 接台股毫秒級即時報價。")
                    self.btn_start.config(state="normal")
        except Exception as e:
            self.log(f"[tick 例外] {e}")

        self.root.after(40, self.tick)

    def on_close(self):
        try:
            self.quote.SKQuoteLib_LeaveMonitor()
        except Exception:
            pass
        try:
            self.log_file.close()
        except Exception:
            pass
        self.root.destroy()


def main():
    if "--check" in sys.argv:
        print("Syntax & imports OK")
        return
    root = tk.Tk()
    StockQuoteTesterApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
