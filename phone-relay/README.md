# AI-GATE 手機中繼（Android）

用一支常開的 Android 手機，以手機上的**個人 LINE** 自動把客服系統的通知發到指定聊天室／群組。
例：喬民宿的賞鯨報名，自動發到船公司的 LINE 群組（不扣任何 LINE 官方帳號的訊息額度）。

> 這是用無障礙服務模擬人在 LINE 裡點選聊天室、按傳送，屬非官方的自動操作；LINE 改版時可能需要調整，
> 也無法保證個人帳號不會被 LINE 限制。只發送伺服器排入的通知，不讀取或自動回覆任何訊息。

## 運作方式
1. 客服系統有表單通知（表單「提交後通知」選「手機個人 LINE」）→ 伺服器排入 `phone_relay_jobs`
2. 手機每 20 秒呼叫 `POST /api/phone-relay/jobs/claim` 領工作
3. 手機叫醒螢幕 → 用 LINE 的「分享」開啟選擇傳送對象 → 搜尋聊天室名稱 → 點選 → 按「傳送」
4. 回報 `POST /api/phone-relay/jobs/{id}`（失敗會重試，最多 3 次；網頁上可看發送紀錄與失敗原因）

## 手機設定
1. 安裝 APK（允許安裝未知來源）
2. 網頁：客服工作台 → 自建表單 → 「手機中繼」→ 新增手機，取得配對碼（10 分鐘有效）
3. App：輸入配對碼 → 配對
4. App：開啟無障礙設定 → 開啟「AI-GATE 手機中繼」
5. App：設定電池不最佳化（ROG 手機另外在「手機管家／自動啟動管理」允許本 App 自動啟動）
6. 手機的**螢幕鎖定設為「無」**（有密碼鎖時無法操作 LINE），LINE 保持登入
7. App：「測試發送」輸入群組名稱試發一則
8. 網頁：表單「提交後通知」選「手機個人 LINE」，填聊天室／群組名稱（和手機 LINE 上顯示的完全一樣）

## 建置
```bash
cd phone-relay
./gradlew assembleDebug     # 產出 app/build/outputs/apk/debug/app-debug.apk
```
需要 JDK 17、Android SDK（platform 35）；`local.properties` 設定 `sdk.dir`。
