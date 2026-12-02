"""
群益 API (SKCOM.dll) — 抓取台指期連續近月 (TX00) 全盤 6 年真實 5 分 K
輸出：
  1. scripts/tx00_5m_raw.txt  (原始回傳文字備份，方便除錯與重新轉換)
  2. public/data/txf_5m.json  (精簡靜態檔，供前端快速載入與聚合)
"""

import json
import os
import time
import tkinter as tk
from datetime import datetime, timedelta, timezone
from tkinter import messagebox, scrolledtext
from typing import Optional

import comtypes
import comtypes.client
import pythoncom

# 繞過部分 comtypes 1.1.10 對 typelib mtime=0 的誤判
comtypes._check_version = lambda *a, **kw: None

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(BASE_DIR, "scripts")
DATA_DIR = os.path.join(BASE_DIR, "public", "data")
RAW_OUT = os.path.join(SCRIPTS_DIR, "tx00_5m_raw.txt")
JSON_OUT = os.path.join(DATA_DIR, "txf_5m.json")
LOG_OUT = os.path.join(SCRIPTS_DIR, "fetch_status.log")
SKLOG_DIR = r"C:\CapitalAPI\Log"
DLL_PATH = r"C:\CapitalAPI\x64\SKCOM.dll"

TW_TZ = timezone(timedelta(hours=8))

os.makedirs(SCRIPTS_DIR, exist_ok=True)
os.makedirs(DATA_DIR, exist_ok=True)
os.makedirs(SKLOG_DIR, exist_ok=True)


def build_chunks(start_ymd: str = "20251120", end_ymd: Optional[str] = None, step_days: int = 24):
    """將區間切分為每段 25 天以內，避免觸發群益 API 單次 12,000 根上限。"""
    start_dt = datetime.strptime(start_ymd, "%Y%m%d")
    end_dt = datetime.strptime(end_ymd, "%Y%m%d") if end_ymd else datetime.now(TW_TZ).replace(tzinfo=None)
    chunks = []
    cur = start_dt
    while cur <= end_dt:
        nxt = min(cur + timedelta(days=step_days), end_dt)
        chunks.append((cur.strftime("%Y%m%d"), nxt.strftime("%Y%m%d")))
        cur = nxt + timedelta(days=1)
    return chunks


def parse_kline_line(line: str):
    """
    解析群益 OnNotifyKLineData bstrData。
    常見新版格式：
      "2026/12/02 08:45, 22800.00, 22815.00, 22795.00, 22810.00, 1234"
    或日期時間分開：
      "2026/12/02, 08:45, 22800.00, 22815.00, 22795.00, 22810.00, 1234"
    回傳 [epoch_minutes, o, h, l, c, v] 或 None。
    """
    parts = [p.strip() for p in line.strip().split(",") if p.strip()]
    if len(parts) < 6:
        return None

    dt_str = parts[0]
    idx = 1
    if len(parts) >= 7 and (":" in parts[1]) and ("/" in parts[0] or "-" in parts[0]):
        dt_str = f"{parts[0]} {parts[1]}"
        idx = 2

    dt_str_norm = dt_str.replace("-", "/")
    dt = None
    for fmt in ("%Y/%m/%d %H:%M:%S", "%Y/%m/%d %H:%M"):
        try:
            dt = datetime.strptime(dt_str_norm, fmt).replace(tzinfo=TW_TZ)
            break
        except ValueError:
            pass
    if dt is None:
        return None

    try:
        o = int(round(float(parts[idx])))
        h = int(round(float(parts[idx + 1])))
        l = int(round(float(parts[idx + 2])))
        c = int(round(float(parts[idx + 3])))
        v = int(round(float(parts[idx + 4])))
    except (ValueError, IndexError):
        return None

    if o <= 0 or h <= 0 or l <= 0 or c <= 0:
        return None

    # 群益 K 線時間為 K 棒結束時間 (如 08:50 代表 08:45~08:50)，轉成 K 棒開盤時間對齊即時分組
    dt_open = dt - timedelta(minutes=5)
    epoch_min = int(dt_open.timestamp() // 60)
    return [epoch_min, o, h, l, c, max(0, v)]


class FetcherApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title("群益 API — 抓取 6 年台指期 (TX00) 全盤 5 分 K")
        self.root.geometry("620x460")
        self.root.configure(bg="#0f172a")
        self.root.lift()
        self.root.attributes("-topmost", True)
        self.root.after(600, lambda: self.root.attributes("-topmost", False))

        # 狀態
        self.phase = "idle"
        self.stocks_ready = False
        # 先探測 2023/01/01~2024/12/31 60分K 是否有歷史資料，再抓取完整 25天分段 5分K
        self.chunks = [("PROBE60", "20230101", "20241231")] + [("5M", s, e) for s, e in build_chunks("20251120")]
        self.chunk_idx = 0
        self.chunk_done = False
        self.chunk_rows = 0
        self.chunk_started_at = 0.0
        self.last_row_at = 0.0
        self.raw_lines: list[str] = []
        self.probe60_rows: list[str] = []
        self.log_file = open(LOG_OUT, "w", encoding="utf-8")

        # UI
        frm = tk.Frame(root, bg="#0f172a", padx=16, pady=14)
        frm.pack(fill="both", expand=True)

        tk.Label(
            frm,
            text="群益 API 登入與抓取設定（僅於本機執行，不會儲存帳號密碼）",
            fg="#e2e8f0",
            bg="#0f172a",
            font=("Microsoft JhengHei UI", 10, "bold"),
        ).pack(anchor="w", pady=(0, 10))

        grid = tk.Frame(frm, bg="#0f172a")
        grid.pack(fill="x", pady=(0, 10))

        tk.Label(grid, text="身分證字號：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).grid(
            row=0, column=0, sticky="w", pady=4
        )
        self.ent_user = tk.Entry(grid, width=28, font=("Consolas", 11))
        self.ent_user.grid(row=0, column=1, sticky="w", padx=6, pady=4)

        tk.Label(grid, text="登入密碼：", fg="#cbd5e1", bg="#0f172a", font=("Microsoft JhengHei UI", 10)).grid(
            row=1, column=0, sticky="w", pady=4
        )
        self.ent_pass = tk.Entry(grid, width=28, show="*", font=("Consolas", 11))
        self.ent_pass.grid(row=1, column=1, sticky="w", padx=6, pady=4)

        self.btn_start = tk.Button(
            frm,
            text="登入並抓取 6 年 TX00 全盤 5 分 K",
            command=self.on_start,
            bg="#2563eb",
            fg="#ffffff",
            font=("Microsoft JhengHei UI", 10, "bold"),
            padx=14,
            pady=6,
            relief="flat",
            cursor="hand2",
        )
        self.btn_start.pack(anchor="w", pady=(2, 10))

        self.lbl_progress = tk.Label(
            frm,
            text=f"準備就緒（25天精細分段共 {len(self.chunks)} 段，補齊近 1 年每根 5分K ＋ 探測 60分K 上限）",
            fg="#93c5fd",
            bg="#0f172a",
            font=("Microsoft JhengHei UI", 9),
        )
        self.lbl_progress.pack(anchor="w", pady=(0, 6))

        self.txt_log = scrolledtext.ScrolledText(
            frm,
            height=15,
            bg="#020617",
            fg="#cbd5e1",
            font=("Consolas", 9),
            insertbackground="#ffffff",
        )
        self.txt_log.pack(fill="both", expand=True)

        # 初始化 COM
        self.init_com()
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.root.after(30, self.tick)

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

            def OnNotifyKLineData(self, bstrStockNo, bstrData):
                try:
                    if bstrData:
                        mode = app.chunks[app.chunk_idx][0] if app.chunk_idx < len(app.chunks) else "5M"
                        if mode == "PROBE60":
                            app.probe60_rows.append(str(bstrData).strip())
                        else:
                            app.raw_lines.append(str(bstrData).strip())
                        app.chunk_rows += 1
                        app.last_row_at = time.time()
                except Exception as e:
                    app.log(f"[OnNotifyKLineData 錯誤] {e}")

            def OnKLineComplete(self, bstrEndString):
                try:
                    app.log(f"[區段完成事件] {bstrEndString} (累計 {len(app.raw_lines)} 筆)")
                    app.chunk_done = True
                except Exception as e:
                    app.log(f"[OnKLineComplete 錯誤] {e}")
                    app.chunk_done = True

        self._reply_sink = comtypes.client.GetEvents(self.reply, ReplyEvents())
        self._quote_sink = comtypes.client.GetEvents(self.quote, QuoteEvents())
        self.log("SKCOM.dll 初始化完成。")

    def on_start(self):
        uid = self.ent_user.get().strip().upper()
        pwd = self.ent_pass.get()
        if not uid or not pwd:
            messagebox.showwarning("提示", "請輸入群益身分證字號與密碼")
            return

        self.btn_start.config(state="disabled")
        self.raw_lines.clear()
        self.probe60_rows.clear()
        self.chunk_idx = 0
        self.stocks_ready = False

        self.log("正在登入群益帳號...")
        code = self.center.SKCenterLib_Login(uid, pwd)
        # 登入完成立即清除密碼欄記憶體與輸入框
        self.ent_pass.delete(0, "end")
        msg = self.center.SKCenterLib_GetReturnCodeMessage(code)
        self.log(f"SKCenterLib_Login 回傳：{code} ({msg})")
        if code not in (0, 2003):
            messagebox.showerror("登入失敗", f"錯誤代碼 {code}：{msg}")
            self.btn_start.config(state="normal")
            return

        self.log("正在連線報價主機 (EnterMonitorLONG)...")
        q_code = self.quote.SKQuoteLib_EnterMonitorLONG()
        q_msg = self.center.SKCenterLib_GetReturnCodeMessage(q_code)
        self.log(f"EnterMonitorLONG 回傳：{q_code} ({q_msg})")
        self.phase = "wait_connect"
        self.connect_started_at = time.time()

    def request_current_chunk(self):
        mode, s_date, e_date = self.chunks[self.chunk_idx]
        self.chunk_done = False
        self.chunk_rows = 0
        self.chunk_started_at = time.time()
        self.last_row_at = 0.0
        minute_num = 60 if mode == "PROBE60" else 5
        label = "探測60分K" if mode == "PROBE60" else "5分K"
        self.lbl_progress.config(
            text=f"抓取中 ({self.chunk_idx + 1}/{len(self.chunks)}) [{label}]：{s_date} ～ {e_date} ｜ 已收 {len(self.raw_lines)} 筆"
        )
        self.log(f"請求區段 {self.chunk_idx + 1}/{len(self.chunks)}: TX00 {s_date}~{e_date} ({label})")
        # sKLineType=0(分線), sOutType=1(新版), sTradeSession=0(全盤)
        code = self.quote.SKQuoteLib_RequestKLineAMByDate("TX00", 0, 1, 0, s_date, e_date, minute_num)
        if code != 0:
            msg = self.center.SKCenterLib_GetReturnCodeMessage(code)
            self.log(f"RequestKLineAMByDate 錯誤：{code} ({msg})")
            self.chunk_done = True

    def finish_and_save(self):
        self.phase = "done"
        try:
            self.quote.SKQuoteLib_LeaveMonitor()
        except Exception:
            pass

        self.log(f"探測 2023~2024 60分K 筆數：{len(self.probe60_rows)}")
        if self.probe60_rows:
            self.log(f"60分K 首筆：{self.probe60_rows[0]}")
        self.log(f"全部區段抓取完成！原始筆數：{len(self.raw_lines)}，開始解析與去重...")
        with open(RAW_OUT, "w", encoding="utf-8") as f:
            for ln in self.raw_lines:
                f.write(ln + "\n")

        if self.raw_lines:
            self.log(f"首筆範例：{self.raw_lines[0]}")
            self.log(f"末筆範例：{self.raw_lines[-1]}")

        by_min: dict[int, list[int]] = {}
        bad = 0
        for ln in self.raw_lines:
            bar = parse_kline_line(ln)
            if bar is None:
                bad += 1
                continue
            by_min[bar[0]] = bar

        bars = [by_min[k] for k in sorted(by_min.keys())]
        payload = {
            "symbol": "TXF",
            "source": "Capital API (TX00 全盤 5分K)",
            "unit": "epochMin_TW_OHLCV",
            "count": len(bars),
            "startTs": bars[0][0] * 60000 if bars else 0,
            "endTs": bars[-1][0] * 60000 if bars else 0,
            "bars": bars,
        }
        with open(JSON_OUT, "w", encoding="utf-8") as f:
            json.dump(payload, f, separators=(",", ":"))

        size_mb = os.path.getsize(JSON_OUT) / (1024 * 1024)
        start_str = datetime.fromtimestamp(bars[0][0] * 60, TW_TZ).strftime("%Y-%m-%d %H:%M") if bars else "-"
        end_str = datetime.fromtimestamp(bars[-1][0] * 60, TW_TZ).strftime("%Y-%m-%d %H:%M") if bars else "-"

        self.log(f"解析完成！有效 5分K：{len(bars)} 根 (略過 {bad} 行)")
        self.log(f"時間範圍：{start_str} ～ {end_str}")
        self.log(f"已輸出：{JSON_OUT} ({size_mb:.2f} MB)")
        self.lbl_progress.config(text=f"完成！共 {len(bars)} 根 5 分 K ({start_str} ~ {end_str})")
        messagebox.showinfo(
            "抓取完成",
            f"已成功取得 {len(bars):,} 根真實 TX00 全盤 5 分 K！\n"
            f"範圍：{start_str} ～ {end_str}\n"
            f"檔案大小：{size_mb:.2f} MB\n\n"
            f"請關閉此視窗並回到 Antigravity 告訴我「抓完了」。",
        )
        self.btn_start.config(state="normal")

    def tick(self):
        try:
            pythoncom.PumpWaitingMessages()
        except Exception:
            pass

        now = time.time()
        if self.phase == "wait_connect":
            if self.stocks_ready:
                self.log("報價主機就緒 (3003)，開始分段抓取歷史 5 分 K...")
                self.phase = "fetching"
                self.request_current_chunk()
            elif now - self.connect_started_at > 30:
                self.log("連線報價主機逾時 (30秒)，請檢查網路或 API 權限。")
                self.phase = "idle"
                self.btn_start.config(state="normal")
        elif self.phase == "fetching":
            idle_done = (self.chunk_rows > 0 and (now - self.last_row_at) > 2.5)
            no_data_timeout = (self.chunk_rows == 0 and (now - self.chunk_started_at) > 10.0)
            hard_timeout = (now - self.chunk_started_at) > 45.0
            if self.chunk_done or idle_done or no_data_timeout or hard_timeout:
                if not self.chunk_done:
                    self.log(f"區段 {self.chunk_idx + 1} 結束 (收到 {self.chunk_rows} 筆)")
                self.chunk_idx += 1
                if self.chunk_idx < len(self.chunks):
                    self.request_current_chunk()
                else:
                    self.finish_and_save()

        self.root.after(20, self.tick)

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


if __name__ == "__main__":
    root = tk.Tk()
    FetcherApp(root)
    root.mainloop()
