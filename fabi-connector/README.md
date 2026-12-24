# AI-GATE FABI 連接器（瀏覽器擴充套件）

每天越南時間 23:20，用你**在這個瀏覽器自己登入**的 FABI 帳號，抓取：
- A02 門市營收（`/api/v3/reports/sale-summary/stores`）
- B04 各門市品項（`/api/v3/reports/sale-summary/items`）

送進 AI-GATE「POS 每日營收」（`/api/connector/pos/*`），日期一律以越南時間 00:00–23:59 計。

- 不登入、不存帳密：沿用 FABI 網頁本身的登入狀態（監看 fabi.ipos.vn 自己發出的請求取得 access_token）。
- 要抓的日期由系統決定：昨天、（越南 22 點後的）今天一律重抓，最近 14 天缺的日子自動補。
- 電腦 23:20 沒開：開機後或每小時檢查一次，當天還沒成功就補跑。

## 安裝（Edge / Chrome）
1. 下載 `fabi-connector.zip` 並解壓縮到固定資料夾（之後不要刪除或搬移）。
2. 網址列開 `edge://extensions`（Chrome 為 `chrome://extensions`），打開「開發人員模式」。
3. 按「載入解壓縮」，選剛才的資料夾。
4. 在 AI-GATE「POS 每日營收」頁按「產生連接器金鑰」，複製金鑰。
5. 點瀏覽器右上角擴充套件圖示 → 填系統網址與金鑰 → 儲存。
6. 在這個瀏覽器開 fabi.ipos.vn 登入一次，再按「立即執行」測試。

## 打包
```bash
cd fabi-connector && zip -r ../public/connector/fabi-connector.zip manifest.json background.js options.html options.js icon128.png README.md
```
