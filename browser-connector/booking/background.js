// AI-GATE Booking 讀後台連接器 — 背景 service worker
// 職責：(1) 接收 content.js 抓到的訂單，推送到 AI-GATE ingest 端點
//       (2) 保活：定時提醒 content.js 重新整理列表頁，避免 extranet 逾時登出
//       (3) 登出偵測：content.js 回報已登出 → 發系統通知請使用者手動重登
// 唯讀取資料，不自動操作平台。

const DEFAULTS = {
  apiBase: '',        // e.g. https://your-ai-gate-domain
  token: '',          // 配對後取得的裝置 token
  keepAliveMin: 10,   // 保活間隔（分）
};

async function cfg() {
  const s = await chrome.storage.local.get(['apiBase', 'token', 'keepAliveMin']);
  return { ...DEFAULTS, ...s };
}

async function postIngest(payload) {
  const { apiBase, token } = await cfg();
  if (!apiBase || !token) return { ok: false, error: '尚未設定 API 位址或配對 token' };
  try {
    const res = await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/booking/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: data.error || `HTTP ${res.status}` };
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}
const postReservations = (reservations) => postIngest({ reservations });

function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    title,
    message,
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'reservations' && Array.isArray(msg.reservations) && msg.reservations.length) {
      const r = await postReservations(msg.reservations);
      if (r.ok) {
        const d = r.data || {};
        await chrome.storage.local.set({ lastSync: Date.now(), lastResult: d, lastError: null });
        sendResponse({ ok: true, data: d });
      } else {
        await chrome.storage.local.set({ lastError: r.error, lastErrorAt: Date.now() });
        sendResponse({ ok: false, error: r.error });
      }
    } else if (msg?.type === 'reconcile' && msg.platform && Array.isArray(msg.confirmation_ids)) {
      // 對帳請求：送出當次完整清單，系統標記「平台已看不到」的訂單為疑似取消（不自動刪）。
      const r = await postIngest({ reconcile: {
        platform: msg.platform, confirmation_ids: msg.confirmation_ids,
        coverage_from: msg.coverage_from, coverage_to: msg.coverage_to,
      } });
      if (r.ok) await chrome.storage.local.set({ lastReconcile: Date.now(), lastReconcileResult: r.data?.reconcile ?? null });
      sendResponse(r);
    } else if (msg?.type === 'traiwan_ingest' && Array.isArray(msg.records) && msg.records.length) {
      // TRAIWAN 連接器：讀後台已售清單+詳情，推送到 TRAIWAN ingest 端點（唯讀）
      const { apiBase, token } = await cfg();
      if (!apiBase || !token) { sendResponse({ ok: false, error: '尚未設定 API 位址或配對 token' }); return; }
      try {
        const res = await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/traiwan/ingest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ records: msg.records }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { await chrome.storage.local.set({ lastError: data.error || `HTTP ${res.status}`, lastErrorAt: Date.now() }); sendResponse({ ok: false, error: data.error || `HTTP ${res.status}` }); }
        else { await chrome.storage.local.set({ lastTraiwanSync: Date.now(), lastTraiwanResult: data, lastError: null }); sendResponse({ ok: true, data }); }
      } catch (e) {
        await chrome.storage.local.set({ lastError: String(e), lastErrorAt: Date.now() });
        sendResponse({ ok: false, error: String(e) });
      }
    } else if (msg?.type === 'traiwan_close_plan' || msg?.type === 'traiwan_open_plan') {
      // 外推同步：向 AI-GATE 取「該鎖的」或「該開回的」房號+日期（唯讀，實際操作在 TRAIWAN 同源由 content script 執行）
      const path = msg.type === 'traiwan_close_plan' ? 'close-plan' : 'open-plan';
      const { apiBase, token } = await cfg();
      if (!apiBase || !token) { sendResponse({ ok: false, error: '尚未設定 API 位址或配對 token' }); return; }
      try {
        const res = await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/traiwan/${path}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { sendResponse({ ok: false, error: data.error || `HTTP ${res.status}` }); }
        else { sendResponse({ ok: true, data }); }
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    } else if (msg?.type === 'traiwan_record_locks') {
      // 記錄連接器實際在 TRAIWAN 做過的鎖房/開房，供日後撤銷關房判斷
      const { apiBase, token } = await cfg();
      if (!apiBase || !token) { sendResponse({ ok: false, error: '尚未設定 API 位址或配對 token' }); return; }
      try {
        const res = await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/traiwan/record-locks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ closed: msg.closed || [], opened: msg.opened || [] }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { sendResponse({ ok: false, error: data.error || `HTTP ${res.status}` }); }
        else { sendResponse({ ok: true, data }); }
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    } else if (msg?.type === 'logged_out') {
      const p = msg.platform || '平台';
      notify('後台已登出', `連接器偵測到 ${p} 後台已登出，請手動重新登入以繼續同步。`);
      await chrome.storage.local.set({ loggedOut: true, loggedOutAt: Date.now(), loggedOutPlatform: p });
      sendResponse({ ok: true });
    } else if (msg?.type === 'order_page' && msg.platform && msg.url) {
      // content.js 在確認「這是訂單頁」(攔到列表 API) 後回報網址，供背景自動開分頁抓單
      await chrome.storage.local.set({ [`otaPageUrl_${msg.platform}`]: msg.url });
      sendResponse({ ok: true });
    } else if (msg?.type === 'cs_page' && msg.platform && msg.url) {
      // content.js 在看到客服對話 API 後回報訊息頁網址，供背景無分頁時自動開啟送出
      await chrome.storage.local.set({ [`csPageUrl_${msg.platform}`]: msg.url });
      sendResponse({ ok: true });
    } else if (msg?.type === 'cs_messages' && (((Array.isArray(msg.messages) && msg.messages.length)) || (Array.isArray(msg.replied) && msg.replied.length) || (Array.isArray(msg.conversations) && msg.conversations.length))) {
      // 客服入站：OTA 收件匣「未回覆」的客人訊息 → AI-GATE 擬稿（不自動送）；
      // 並帶上「已回覆」訂單號讓伺服器清掉其舊草稿（＝與 Booking 未回覆同步）
      const { apiBase, token } = await cfg();
      if (!apiBase || !token) { sendResponse({ ok: false, error: '尚未設定 API 位址或配對 token' }); return; }
      try {
        const res = await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/cs/ingest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ platform: msg.platform, messages: msg.messages || [], replied: msg.replied || [], conversations: msg.conversations || [] }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { sendResponse({ ok: false, error: data.error || `HTTP ${res.status}` }); }
        else { await chrome.storage.local.set({ lastCsIngest: Date.now(), lastCsResult: data }); sendResponse({ ok: true, data }); }
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    } else if (msg?.type === 'cs_debug' && msg.status) {
      // 連接器狀態回報 → 存到伺服器，供「客服草稿」頁顯示（純診斷）
      const { apiBase, token } = await cfg();
      if (apiBase && token) {
        try {
          await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/cs/debug`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ status: msg.status }),
          });
        } catch (e) {}
      }
      sendResponse({ ok: true });
    } else if (msg?.type === 'cs_outbox_claim') {
      // 本頁 content.js 來領待送清單：背景做 fetch（CORS 安全），claim 成 sending 回給該頁自己送
      const { apiBase, token } = await cfg();
      if (!apiBase || !token) { sendResponse({ ok: false, error: '尚未設定 API 位址或配對 token' }); return; }
      try {
        const qs = msg.platform ? `?platform=${encodeURIComponent(msg.platform)}` : '';
        const res = await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/cs/outbox${qs}`, { headers: { Authorization: `Bearer ${token}` } });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) { sendResponse({ ok: false, error: d.error || `HTTP ${res.status}` }); return; }
        sendResponse({ ok: true, items: Array.isArray(d.items) ? d.items : [] });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    } else if (msg?.type === 'cs_outbox_report' && Array.isArray(msg.results)) {
      // 本頁回報送出結果：背景 POST
      const { apiBase, token } = await cfg();
      if (!apiBase || !token) { sendResponse({ ok: false, error: '尚未設定' }); return; }
      try {
        const res = await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/cs/outbox`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ results: msg.results }),
        });
        const sent = msg.results.filter(r => r && r.ok).length;
        await chrome.storage.local.set({ lastCsOutbox: Date.now(), lastCsOutboxResult: { sent, failed: msg.results.length - sent } });
        sendResponse({ ok: res.ok });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    } else {
      sendResponse({ ok: false, error: 'unknown message' });
    }
  })();
  return true; // async
});

// 保活 + TRAIWAN 定時自動同步
async function setupAlarm() {
  const s = await chrome.storage.local.get(['keepAliveMin', 'traiwanAutoMin']);
  chrome.alarms.create('keepAlive', { periodInMinutes: Math.max(5, s.keepAliveMin || 10) });
  chrome.alarms.create('traiwanAuto', { periodInMinutes: Math.max(5, s.traiwanAutoMin || 15) });
  // 客服出站專用：短週期輪詢，讓手動「透過連接器送出」能及時送出（不必等 keepAlive）
  chrome.alarms.create('csOutbox', { periodInMinutes: 1 });
}
chrome.runtime.onInstalled.addListener(() => { setupAlarm(); bgHeartbeat(); reinjectOpenTabs(); });
chrome.runtime.onStartup.addListener(() => { setupAlarm(); bgHeartbeat(); reinjectOpenTabs(); });
chrome.storage.onChanged.addListener(c => { if (c.keepAliveMin || c.traiwanAutoMin) setupAlarm(); });

// 擴充安裝/更新時，MV3 不會把新 content.js 注入「已開著」的分頁（舊腳本成孤兒、不再運作）。
// 用 executeScript 重注入會因 isolated world 內舊腳本的 const 重複宣告而整段報錯失敗；
// 最可靠是直接重載分頁（＝自動 F5），產生全新 document 讓 manifest 乾淨注入新 content.js。
async function reinjectOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: OTA_TAB_URLS });
    for (const t of tabs) {
      if (t.id == null) continue;
      try { await chrome.tabs.reload(t.id, { bypassCache: false }); } catch (e) {}
    }
  } catch (e) {}
}

// 背景心跳：無條件回報「實際在跑的連接器版本與狀態」到伺服器（背景 service worker 不會像分頁被孤兒化）。
// 用來確認使用者是否真的載入了新版，以及是否開著 Booking 分頁、有無待送。
async function bgHeartbeat() {
  try {
    const { apiBase, token } = await cfg();
    if (!apiBase || !token) return;
    const base = apiBase.replace(/\/$/, '');
    let ver = ''; try { ver = chrome.runtime.getManifest().version; } catch (e) {}
    const tabs = await chrome.tabs.query({ url: 'https://admin.booking.com/*' });
    let peek = null;
    try {
      const r = await fetch(`${base}/api/connector/cs/outbox?peek=1`, { headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) { const d = await r.json().catch(() => ({})); peek = Number(d.count) || 0; }
    } catch (e) {}
    const { lastCsOutboxResult } = await chrome.storage.local.get(['lastCsOutboxResult']);
    await fetch(`${base}/api/connector/cs/debug`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ status: { source: 'bg', ver, bookingTabs: tabs.length, peek, outbox: lastCsOutboxResult || null, at: Date.now() } }),
    });
  } catch (e) {}
}

const OTA_TAB_URLS = [
  'https://admin.booking.com/*',
  'https://*.agoda.com/*',
  'https://*.trip.com/*',
  'https://*.ctrip.com/*',
  'https://*.asiayo.com/*',
  'https://*.expediapartnercentral.com/*',
];
const TRAIWAN_TAB_URLS = ['https://pms.traiwan.com/*'];

const OTA_PLATFORMS = ['booking_com', 'agoda', 'trip_com', 'asiayo', 'expedia'];
function hostPlatform(url = '') {
  if (url.includes('booking.com')) return 'booking_com';
  if (url.includes('agoda.com')) return 'agoda';
  if (url.includes('trip.com') || url.includes('ctrip.com')) return 'trip_com';
  if (url.includes('asiayo.com')) return 'asiayo';
  if (url.includes('expediapartnercentral.com')) return 'expedia';
  return null;
}
// FABI 式：背景開訂單頁 → 等 content.js 載入/攔截/自動推送 → 關掉。使用者不必自己開著分頁。
async function autoGrab(url) {
  let tab = null;
  try {
    tab = await chrome.tabs.create({ url, active: false });
    await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
    await new Promise(r => setTimeout(r, 40000));  // 給足 SPA 載入＋攔截＋節流推送的時間
  } catch (e) {
    // 開分頁失敗就略過，不影響其他平台
  } finally {
    if (tab?.id != null) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// 客服出站 fallback：有待送草稿就由背景「自己開一個全新 Booking 分頁」去送再關。
// 重點：不再因為「使用者已開著 Booking 分頁」就略過——因為擴充更新後，使用者那個舊分頁裡的
// content script 可能已孤兒化（chrome.runtime 失效）而不會送。開全新分頁的 content.js 一定是新的。
let csOutboxBusy = false;
async function processCsOutbox() {
  if (csOutboxBusy) return;
  const { apiBase, token } = await cfg();
  if (!apiBase || !token) return;
  const base = apiBase.replace(/\/$/, '');
  // peek：只問待送筆數（不 claim）
  let count = 0;
  try {
    const res = await fetch(`${base}/api/connector/cs/outbox?peek=1`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return;
    const d = await res.json().catch(() => ({}));
    count = Number(d.count) || 0;
  } catch (e) { return; }
  if (count <= 0) return;
  // 已開著 Booking 分頁 → 由該分頁 content.js 自己送，背景不要再開分頁（避免狂開分頁）
  const openTabs = await chrome.tabs.query({ url: 'https://admin.booking.com/*' });
  if (openTabs.length) return;
  // 沒開分頁才自開；且 10 分鐘冷卻，避免送不出去時無限開分頁
  const { lastCsAutoOpenAt } = await chrome.storage.local.get(['lastCsAutoOpenAt']);
  if (lastCsAutoOpenAt && Date.now() - lastCsAutoOpenAt < 10 * 60_000) return;
  csOutboxBusy = true;
  let tempTab = null;
  try {
    await chrome.storage.local.set({ lastCsAutoOpenAt: Date.now() });
    const { csPageUrl_booking_com } = await chrome.storage.local.get(['csPageUrl_booking_com']);
    const openUrl = csPageUrl_booking_com || 'https://admin.booking.com/hotel/hoteladmin/extranet_ng/manage/messaging/inbox.html';
    tempTab = await chrome.tabs.create({ url: openUrl, active: false });
    await chrome.tabs.update(tempTab.id, { autoDiscardable: false }).catch(() => {});
    await new Promise(r => setTimeout(r, 45000));  // 給該頁 content.js 載入(+6s 首輪)＋送出＋回報
    await chrome.storage.local.set({ lastCsOutbox: Date.now(), lastCsOutboxResult: { autoOpened: true } });
  } catch (e) {
    await chrome.storage.local.set({ lastCsOutbox: Date.now(), lastCsOutboxResult: { error: String(e) } });
  } finally {
    if (tempTab?.id != null) chrome.tabs.remove(tempTab.id).catch(() => {});
    csOutboxBusy = false;
  }
}

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name === 'keepAlive') {
    const cfg = await chrome.storage.local.get([
      'otaEnabled',
      ...OTA_PLATFORMS.map(p => `otaPageUrl_${p}`),
    ]);
    if (cfg.otaEnabled === false) return;   // 關閉各大平台抓單 → 不保活、不自動開
    // 使用者已開著的分頁：維持保活刷新（用他自己的分頁，優先）
    const openTabs = await chrome.tabs.query({ url: OTA_TAB_URLS });
    const openPlatforms = new Set(openTabs.map(t => hostPlatform(t.url)).filter(Boolean));
    for (const tab of openTabs) {
      if (tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'keep_alive' }).catch(() => {});
    }
    // 抓單開啟即自動開：對「沒有開著分頁」且已記住訂單頁網址的平台，背景開一下抓單再關
    {
      for (const plat of OTA_PLATFORMS) {
        if (openPlatforms.has(plat)) continue;        // 已有使用者的分頁 → 不重複開
        const url = cfg[`otaPageUrl_${plat}`];
        if (!url) continue;                            // 尚未記住該平台訂單頁網址（需先手動開一次）
        await autoGrab(url);                           // 逐一開（不並行，較不像機器人）
      }
    }
    // 客服出站：領取待送草稿，請 Booking 分頁的 content.js 送出，再回報結果
    await processCsOutbox().catch(() => {});
  } else if (alarm.name === 'csOutbox') {
    await bgHeartbeat();                      // 每分鐘回報版本/狀態（確認真的載到新版）
    await processCsOutbox().catch(() => {});
  } else if (alarm.name === 'traiwanAuto') {
    const { traiwanAutoEnabled } = await chrome.storage.local.get(['traiwanAutoEnabled']);
    if (traiwanAutoEnabled !== true) return;   // 預設關；使用者在設定頁開啟才自動同步
    const tabs = await chrome.tabs.query({ url: TRAIWAN_TAB_URLS });
    // 只對第一個已開啟的 TRAIWAN 分頁觸發，避免重複
    const tab = tabs[0];
    if (tab?.id != null) chrome.tabs.sendMessage(tab.id, { type: 'traiwan_auto_run' }).catch(() => {});
  }
});
