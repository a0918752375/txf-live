# 台指即時看盤室（TXF Chart Workbench — Live Edition）

本部署套件可直接上傳至 **Cloudflare Pages**，自動啟用前端看盤介面與 `/api/quote` 無伺服器即時報價代理（串接臺灣期貨交易所 MIS API）。

## 檔案結構
- `public/index.html`：完整單頁看盤室（支援多圖分割、SMA 均線設定、畫線工具、逐根回放、CSV 匯入與即時報價列）
- `functions/api/quote.js`：Cloudflare Pages Function，自動轉發 `https://mis.taifex.com.tw/futures/api/getQuoteList` 並回傳正規化即時成交價與五檔委買賣

## 部署步驟（Cloudflare Pages）
1. 將本資料夾推送至您的 GitHub / GitLab 儲存庫，或於本機安裝 Wrangler CLI（`npm i -g wrangler`）。
2. 在 Cloudflare Dashboard 建立 **Pages** 專案並連結儲存庫，將 **Build output directory** 設為 `public`（留空 Build command），Cloudflare 會自動辨識 `functions/api/quote.js`。
   - 或直接於本機執行：`wrangler pages deploy public`（在專案根目錄執行，會自動打包 `functions/`）。
3. 部署完成後開啟您的 `*.pages.dev` 網址，網站會自動偵測並連線 `/api/quote` 顯示台指期（TXF / MXF / TMF）即時報價與即時 K 棒跳動。
