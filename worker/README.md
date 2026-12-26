# ai-gate-worker（獨立自動化 worker）

在**另一台 VM**（非主 app 部署）執行的瀏覽器自動化 worker。各部門需要的「登入外部系統上傳/下載」任務都掛在這裡，用 `tasks/` 分檔擴充。

> 主 app（`src/`）不含、也不得含瀏覽器自動化；本目錄是唯一例外（見根目錄 CLAUDE.md）。

## 第一個任務：IVT 上傳（盤點／訂貨）
主 app 產生的 IVT 匯入檔（`盤點・訂貨` 頁的「IVT 盤點／IVT 訂貨」下載）交給此 worker 代上傳到 `ivt.ipos.vn`。

## VM 建置（Ubuntu 22.04，1 vCPU/1GB 即可）
```bash
# Node 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# 取得本目錄（git clone 專案或只複製 worker/），然後
cd worker
cp .env.example .env      # 填入 IVT 帳密（.env 不會進版控）
npm install               # 會自動 npx playwright install chromium
sudo npx playwright install-deps   # 安裝 headless Chromium 系統相依
```

## 執行
兩種取檔方式：

**手動檔**（自己先從主 app 下載 IVT 盤點/訂貨檔）：
```bash
node run.mjs ivt-upload --page stock-taking   --file /path/IVT盤點_YL_2026-08-29.xlsx
node run.mjs ivt-upload --page purchase-order --file /path/IVT訂貨_YL_2026-08-29.xlsx
```

**自動取檔**（worker 直接向主 app 抓「該門市最新盤點」的 IVT 檔，免手動下載）：
```bash
node run.mjs ivt-upload --page stock-taking   --store YL
node run.mjs ivt-upload --page purchase-order --store YL
```
需在 `.env` 設 `APP_BASE_URL` 與 `WORKER_SECRET`；**主 app 端**另需設環境變數：
- `WORKER_SECRET`（與此處相同的共用密鑰）
- `WORKER_OWNER_ID`（公司 owner 的 profile id，決定抓誰的資料）

成功／失敗會輸出一行 JSON；失敗時於 `out/` 存錯誤截圖。

## 首次上線一定要做（重要）
本 worker 的登入與上傳**選擇器是預設猜測**，因為開發時無法連到 IVT 實際畫面。第一次請：
1. 先設 `HEADLESS=false` 跑一次，肉眼看流程停在哪。
2. 若卡住，打開 IVT 對應頁，用瀏覽器「檢查元素」取得正確選擇器，覆寫到 `.env`：
   - 登入：`IVT_SEL_USERNAME` / `IVT_SEL_PASSWORD` / `IVT_SEL_SUBMIT`
   - 上傳：`IVT_SEL_IMPORT_OPEN` / `IVT_SEL_FILE_INPUT` / `IVT_SEL_CONFIRM`
3. 跑到成功後把 `HEADLESS` 設回 `true`，即可排程（cron）或由主 app 觸發。

## 排程（選用）
```bash
# 每天 03:10 上傳某固定檔（範例）
10 3 * * * cd /opt/ai-gate-app/worker && node run.mjs ivt-upload --page stock-taking --file /data/latest-count.xlsx >> /var/log/ivt.log 2>&1
```

## 擴充其他部門任務
在 `tasks/` 新增 `xxx.mjs`（export `run(args)`），並在 `run.mjs` 的 `TASKS` 註冊即可共用同一台 VM。

## 第二個任務：多分鏡配音影片合成（video-render）
> 功能開關：主 app（Vercel）設 `STORY_VIDEO_ENABLED=true` 才會顯示面板、接受任務；VM 建好前保持未設定。

主 app 行銷自動化「影片產出」單元的「多分鏡配音影片」建立任務後，由此 worker 領取並合成：
逐段請主 app 產圖＋ElevenLabs 配音（金鑰與扣點都在主 app）→ 套 HTML 版型截圖（標題＋畫面＋字幕）→ ffmpeg 每段緩慢放大、對齊配音長度 → 串接 → 選配背景音樂 → 上傳到主 app 的 Storage。

### VM 需求
- 規格：2 vCPU / 4GB RAM 起（ffmpeg 轉檔吃 CPU；1 支 5 段約 30～40 秒的影片在 2 vCPU 上約 1～2 分鐘）
- 系統套件：
  ```bash
  sudo apt-get install -y ffmpeg fonts-noto-cjk   # 合成用 ffmpeg/ffprobe；中文字型（沒裝字幕會變方塊）
  ```
- 其餘同上方 VM 建置（Node 20、`npm install`、`npx playwright install-deps`）

### 設定（`.env`）
| 變數 | 說明 |
| --- | --- |
| `APP_BASE_URL` | 主 app 網址，例 `https://www.im-tourist.com` |
| `WORKER_SECRET` | 與主 app 相同的共用密鑰（主 app 也要設 `WORKER_SECRET`） |
| `BGM_DIR` | 選填。背景音樂資料夾（mp3/m4a/aac/wav），每支影片隨機挑一首；**請放有授權的音樂** |
| `BGM_VOLUME` | 選填。背景音樂音量，預設 `0.12` |
| `POLL_SECONDS` | 選填。常駐模式檢查間隔，預設 15 |
| `CHROMIUM_PATH` / `FFMPEG_PATH` / `FFPROBE_PATH` | 選填。非預設路徑時指定 |

### 執行
```bash
node run.mjs video-render          # 處理一筆就結束（沒有任務直接結束）
node run.mjs video-render --loop   # 常駐，建議用 systemd 或 pm2 守護
```
任務卡在「合成中」超過 30 分鐘（例如 VM 重開）會自動被重新領取；已產生的圖片與配音不會重複產生、不會重複扣點。

### 授權聲明
分鏡流程、旁白／畫面提示詞規範與版型概念參考 [Pixelle-Video](https://github.com/AIDC-AI/Pixelle-Video)（Copyright (C) 2025 AIDC-AI，Apache License 2.0）。本目錄程式碼與版型 HTML/CSS 為本專案自行撰寫，未複製其原始碼。

## Agent Bot Runner（`agent-bot-runner.mjs`）
放在**公司自己的電腦**（Mac／Windows／Linux，Node 18+，不需 `npm install`）。員工在網頁 `/bots` 送出的任務，由這台電腦已登入的 `claude`（Claude Code）或 `gemini`（Gemini CLI）執行，用的是該帳號的月租額度。只有後台「公司管理」勾選了「Agent Bot（月租額度）」的公司可用。

1. 這台電腦先安裝並登入 CLI：`claude`（登入 Claude Pro/Max 帳號）、`gemini`（Google 帳號登入），至少一個。
2. 公司負責人／管理員在網頁 `/bots` →「產生配對碼」。
3. 配對（設定存在 `~/.ai-gate-bot.json`）：
```bash
node worker/agent-bot-runner.mjs --pair ABCD-EFGH --server https://www.im-tourist.com --name 辦公室Mac
```
4. 常駐執行：
```bash
node worker/agent-bot-runner.mjs
```
任務在空的暫存資料夾執行，內容只經 stdin 傳給 CLI；不開放需要授權的工具動作。
