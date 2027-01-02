# AI-GATE FABI 連接器（瀏覽器擴充套件）

每天越南時間 23:20，用你**在這個瀏覽器自己登入**的 FABI 帳號，抓取：
- A02 門市營收（`/api/v3/reports/sale-summary/stores`）
- B04 各門市品項（`/api/v3/reports/sale-summary/items`）

送進 AI-GATE「POS 每日營收」（`/api/connector/pos/*`），日期一律以越南時間 00:00–23:59 計。

另外（v1.1.0 起），若這個瀏覽器有登入 IVT 進銷存（ivt.ipos.vn），也會抓：
- 出庫逐筆明細（`apiivt.ipos.vn/api/report/v1/inventory/stock-out-details`，gi_type 1～9）
- 入庫逐筆明細（`apiivt.ipos.vn/api/report/v1/inventory/stock-in-details`，gr_type 1～10）

送進 `/api/connector/ivt/*`：
- POS 銷售耗用（出庫 gi_type 7）在系統存每日 × 倉庫 × 品項彙總（`ivt_pos_usage_daily`），永久保留
- 其他出入庫逐筆存 `ivt_stock_lines`，保留 60 天
- 完整逐筆每天轉成 CSV（gzip）存到系統 Google Drive：`AI-GATE 系統存檔 / IVT 進銷存 / owner-xxxx / YYYY-MM / YYYY-MM-DD_出庫.csv.gz`（記錄在 `ivt_archive_files`）IVT 的簽章約 1 分鐘有效且與 API 路徑綁定，連接器會在背景開 IVT 的 Chi tiết xuất／Chi tiết nhập 報表頁（必要時按一次「Lọc」），取得 IVT 網頁自己剛發出的報表請求標頭，再把一天切成 48 個半小時時段同時抓；要抓的日期由系統決定（昨天、越南 22 點後的今天，及最近 7 天缺的日子）。

- 不登入、不存帳密：沿用 FABI 網頁本身的登入狀態（監看 fabi.ipos.vn 自己發出的請求取得 access_token）。
- 要抓的日期由系統決定：昨天、（越南 22 點後的）今天一律重抓，最近 14 天缺的日子自動補。
- 電腦 23:20 沒開：開機後或每小時檢查一次，當天還沒成功就補跑。

## 補抓日期範圍（v1.2.0 起）
擴充套件視窗的「補抓日期範圍」選起訖日期與 FABI／IVT，按「開始補抓」會一天一天抓（已有的日期會覆蓋更新）。
待抓日期存在瀏覽器裡，中途關閉瀏覽器或失敗，下次開啟或每小時檢查時會從剩下的日期接著抓。一次最多 400 天。

## 登入失敗通知（v1.3.0 起）
FABI 或 IVT 被登出時，除了 Windows 通知，連接器也會回報主 app（`/api/connector/pos/alert`），由主 app 透過 LINE 手機中繼發到「POS 每日營收」頁設定的聊天室（同一種通知 6 小時內只發一次）。連接器不會自動登入。

## TPBank Biz（v1.4.0 起，試做）
在 biz.tpb.vn 頁面載入前以 MAIN world content script 注入 `tpbank-inject.js`（不受網頁 CSP 阻擋），唯讀記錄網銀自己發出的 `/gateway/api/` 請求與回應；擴充套件視窗的「匯出樣本」下載樣本檔（之後新增網站在 options.js 的 SAMPLE_SOURCES 加一行）（10 碼以上數字遮罩、權杖類欄位移除、標頭只留名稱），供開發者分析。不登入、不存帳密、不發起任何交易。

v1.5.0 起，「匯出樣本」另會在使用者已登入的 TPBank 分頁裡，沿用網銀剛送出時的標頭與查詢內容，各送一次唯讀查詢（交易明細 `history/paging`、彙總 `history/summary`、繳費紀錄 `customer-trans/searchs`、分類 `category/list`，每頁 5 筆），回應遮罩後放進樣本。登入標頭與查詢內容只存在 `chrome.storage.session`（關閉瀏覽器即清除），不寫進樣本。

## 安裝（Edge / Chrome）
1. 下載 `fabi-connector.zip` 並解壓縮到固定資料夾（之後不要刪除或搬移）。
2. 網址列開 `edge://extensions`（Chrome 為 `chrome://extensions`），打開「開發人員模式」。
3. 按「載入解壓縮」，選剛才的資料夾。
4. 在 AI-GATE「POS 每日營收」頁按「產生連接器金鑰」，複製金鑰。
5. 點瀏覽器右上角擴充套件圖示 → 填系統網址與金鑰 → 儲存。
6. 在這個瀏覽器開 fabi.ipos.vn（有用 IVT 的話也開 ivt.ipos.vn）登入一次，再按「立即執行」測試。

## 打包
```bash
cd fabi-connector && zip -qr ../public/connector/fabi-connector.zip . -x 'README.md'
```

v1.6.0 起，TPBank 自動同步：網銀分頁開著且最近有網銀請求時（打開網銀即觸發，之後每小時一次；每晚排程也會順便同步），沿用網銀自己送出時的標頭，在該分頁內唯讀查詢 `history/summary`（取筆數與 maxEntryNo）、`history/paging`（每頁 100 筆，不接受時改 25 筆）、`customer-trans/searchs`（繳費紀錄），以 31 天為一段，送到 `/api/connector/bank/tpbank/ingest`。日期範圍由 `/api/connector/bank/tpbank/plan` 決定：第一次往回 90 天，之後從上次同步到的日期往前重疊 3 天。主 app「銀行收支」頁（/finance/bank）顯示每日收支、交易明細與繳費紀錄。網銀登入過期或分頁關閉就略過，不影響 FABI／IVT。

v1.7.0 起，FABI 每天另抓付款方式（B07）：`/api/v3/reports/sale-summary/payment-methods`（by_days=1）先抓全品牌合計，再以 `list_store_uid` 逐店抓；各店加總與全品牌相差超過 1% 時只存全品牌。隨 `/api/connector/pos/ingest` 的 `payments` 送入 `pos_daily_payments`（store_uid 空字串＝全品牌），顯示在「POS 每日營收」頁的「付款方式」。付款方式抓取失敗不影響營收與品項。
