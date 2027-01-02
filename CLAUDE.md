## 回應風格

* 簡潔直接，不解釋原因
* 直接給答案或處理結果
* 不加前言、不加總結

## 工作原則
- 每次只讀取必要的檔案，不要一次讀取整個專案
- 修改前先確認檔案路徑，不要猜測
- 大型重構分多個小步驟執行

## 禁止行為
- 禁止啟動 dev server
- 禁止執行 find / rg / grep 掃描整個專案

> 例外：`worker/` 目錄為獨立自動化 worker（在另一台 VM 執行，非本 app 部署），允許使用 Playwright/瀏覽器自動化並於該目錄內安裝套件。此例外僅限 `worker/`，主 app（`src/`）仍不得引入瀏覽器自動化或新套件。
>
> 例外：`desktop-connector/` 目錄為 AI-GATE 桌面連接器（安裝在客人 Windows 電腦的端點程式），可透過 AdsPower Local API 建立／開啟設定檔並使用瀏覽器自動化帶入文案，允許於該目錄內安裝套件。發布動作一律由使用者自行按下，不做無人值守的自動發文、互動或養號。此例外僅限 `desktop-connector/`，主 app（`src/`）只提供 `/api/connector/*` 任務 API。
>
> 例外：`phone-relay/` 目錄為 AI-GATE 手機中繼（使用者自己常開的 Android 手機上的 App，Kotlin），可用無障礙服務操作手機上的個人 LINE，把客服系統排入的通知（例如表單通知）自動發到使用者指定的聊天室／群組，允許於該目錄內使用 Android／Gradle 相依套件。只發送伺服器排入的通知，不做讀取他人訊息、自動回覆客人或養號。此例外僅限 `phone-relay/`，主 app（`src/`）只提供 `/api/phone-relay/*` 任務 API。
>
> 例外：`fabi-connector/` 目錄為 FABI／IVT（iPOS）瀏覽器擴充套件連接器，安裝在使用者自己的 Edge/Chrome，沿用使用者手動登入 FABI（POS）與 IVT（進銷存）的狀態，每天抓取門市營收、品項報表與 IVT 出入庫逐筆明細送到主 app。不登入、不存帳密、不繞過 FABI／IVT 的自動化登入限制；IVT 簽章只沿用 IVT 網頁自己發出的請求標頭，不自行計算。TPBank Biz（biz.tpb.vn，企業網銀）僅在使用者自己已登入的分頁內：記錄網銀自己發出的請求，並可沿用網銀自己送出時的標頭送出唯讀查詢（交易明細、交易彙總、繳費紀錄、分類清單）；查詢結果（交易明細、繳費紀錄）送到主 app 的「銀行收支」；登入標頭與查詢內容只存在瀏覽器記憶體，不寫入樣本或伺服器；不登入、不存帳密、不發起轉帳／付款或任何交易、不送出表單。此例外僅限 `fabi-connector/`，主 app（`src/`）只提供 `/api/connector/pos/*`、`/api/connector/ivt/*`、`/api/connector/bank/*`、「POS 每日營收」頁、「銀行收支」頁與進銷存相關頁面。
>
> 例外：主 app 已核准使用動畫套件 `motion`（Motion，MIT），用於公開官網進階動畫。除此之外主 app 仍不得引入新套件。
>
> 例外：`shopee-connector/` 目錄為蝦皮賣家中心瀏覽器擴充套件連接器，安裝在使用者自己的 Edge/Chrome，沿用使用者手動登入蝦皮賣家中心的狀態（不登入、不存帳密、不繞過蝦皮的自動化登入限制），讀取聊天室訊息、訂單與商品資料送到主 app；並依使用者明確要求，允許由 AI 產生內容後，在聊天室自動送出回覆（無需使用者逐筆點擊送出）。使用者已確認知悉此屬無人值守自動互動，可能違反蝦皮服務條款並有限制或停權帳號之風險，自行承擔。允許於該目錄內安裝套件。此例外僅限 `shopee-connector/`，主 app（`src/`）只提供 `/api/connector/shopee/*` 任務 API。

## 模型設定
- 優先使用最新的 Claude 模型（claude-sonnet-4-6、claude-opus-4-8）

## Auth 參考

**Clients**
- `src/lib/supabase/server.ts` → `createClient()`
- `src/lib/supabase/admin.ts` → `createAdminClient()`

**取得用戶與權限**
```ts
const { data: { user } } = await supabase.auth.getUser()
const { data: profile } = await supabase
  .from('profiles')
  .select('*')
  .eq('id', user.id)
  .single()
```

**用戶類型**：`profile.user_type` → `'admin' | 'employee' | 'external'`

**HTTP 狀態碼**
- 未登入 → 401
- 餘額不足 → 402
- 停用 → 403

**路由判斷**
- Admin：`profile.user_type === 'admin'` → `/admin`
- 其他：`/dashboard`

## Git 工作流

**每次開始工作前**執行：
```
git pull --rebase
```
若出現 merge conflict，告知我再繼續。

**每次修改完畢後**自動執行（不需詢問）：
1. git add -A
2. git commit -m "描述本次修改內容"
3. git push
   - 若被拒，自動執行 git pull --rebase 再 push
   - 除非有 merge conflict 需手動解決，才告知我
