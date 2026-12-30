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
    } else if (msg?.type === 'cs_messages' && (((Array.isArray(msg.messages) && msg.messages.length)) || (Array.isArray(msg.replied) && msg.replied.length))) {
      // 客服入站：OTA 收件匣「未回覆」的客人訊息 → AI-GATE 擬稿（不自動送）；
      // 並帶上「已回覆」訂單號讓伺服器清掉其舊草稿（＝與 Booking 未回覆同步）
      const { apiBase, token } = await cfg();
      if (!apiBase || !token) { sendResponse({ ok: false, error: '尚未設定 API 位址或配對 token' }); return; }
      try {
        const res = await fetch(`${apiBase.replace(/\/$/, '')}/api/connector/cs/ingest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ platform: msg.platform, messages: msg.messages || [], replied: msg.replied || [] }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { sendResponse({ ok: false, error: data.error || `HTTP ${res.status}` }); }
        else { await chrome.storage.local.set({ lastCsIngest: Date.now(), lastCsResult: data }); sendResponse({ ok: true, data }); }
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    } else if (msg?.type === 'run_cs_outbox') {
      // content.js 驅動出站：背景領取待送草稿並送出（不依賴背景 alarm 是否有觸發）
      processCsOutbox().catch(() => {});
      sendResponse({ ok: true });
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
  chrome.alarms.create('csOutbox', { periodInMinutes: 2 });
}
chrome.runtime.onInstalled.addListener(setupAlarm);
chrome.runtime.onStartup.addListener(setupAlarm);
chrome.storage.onChanged.addListener(c => { if (c.keepAliveMin || c.traiwanAutoMin) setupAlarm(); });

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

// 客服出站：背景負責 GET（領取/claim）與 POST（回報）——MV3 只有背景 service worker 有跨網域
// 權限；content.js 直接 fetch AI-GATE 會被頁面 CORS 擋。送訊動作才交給已就緒的 Booking 分頁 content.js。
let csOutboxBusy = false;
// 等某分頁的 content.js 就緒（cs_ping 有回應）；成功回傳該分頁的回應，逾時回 null
async function waitTabReady(tabId, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try { const r = await chrome.tabs.sendMessage(tabId, { type: 'cs_ping' }); if (r && r.ok) return r; }
    catch (e) { /* content.js 尚未載入：Receiving end does not exist */ }
    await new Promise(r => setTimeout(r, 1500));
  }
  return null;
}
async function processCsOutbox() {
  if (csOutboxBusy) return;
  const { apiBase, token } = await cfg();
  if (!apiBase || !token) return;   // 客服出站獨立於「各大平台抓單」開關，使用者按了送出就要送
  const base = apiBase.replace(/\/$/, '');
  // 背景先 GET 領取並 claim（CORS 安全）
  let items = [];
  try {
    const res = await fetch(`${base}/api/connector/cs/outbox`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) { await chrome.storage.local.set({ lastCsOutbox: Date.now(), lastCsOutboxResult: { error: `GET HTTP ${res.status}` } }); return; }
    const d = await res.json().catch(() => ({}));
    items = Array.isArray(d.items) ? d.items : [];
  } catch (e) { await chrome.storage.local.set({ lastCsOutbox: Date.now(), lastCsOutboxResult: { error: 'GET ' + String(e) } }); return; }
  if (!items.length) return;

  csOutboxBusy = true;
  let tempTab = null;
  try {
    // 找已開著且就緒的 Booking 分頁；沒有就背景開訊息頁並等它載入
    let tabId = null;
    const open = await chrome.tabs.query({ url: 'https://admin.booking.com/*' });
    for (const t of open) { if (t.id != null && await waitTabReady(t.id, 3000)) { tabId = t.id; break; } }
    if (tabId == null) {
      const { csPageUrl_booking_com } = await chrome.storage.local.get(['csPageUrl_booking_com']);
      const openUrl = csPageUrl_booking_com || 'https://admin.booking.com/hotel/hoteladmin/extranet_ng/manage/booking_conversations.html';
      tempTab = await chrome.tabs.create({ url: openUrl, active: false });
      await chrome.tabs.update(tempTab.id, { autoDiscardable: false }).catch(() => {});
      if (await waitTabReady(tempTab.id, 40000)) tabId = tempTab.id;
    }
    if (tabId == null) {
      // 沒有可用分頁 → 退回失敗讓下輪重試
      await reportCsResults(base, token, items.map(it => ({ id: it.id, ok: false, error: '找不到可用的 Booking 分頁' })));
      await chrome.storage.local.set({ lastCsOutbox: Date.now(), lastCsOutboxResult: { error: 'no ready tab' } });
      return;
    }
    const results = [];
    for (const it of items) {
      let r = null;
      for (let attempt = 0; attempt < 3 && !(r && r.ok); attempt++) {
        if (attempt) await new Promise(res => setTimeout(res, 2000));
        try { r = await chrome.tabs.sendMessage(tabId, { type: 'cs_send', productId: it.reservation_id, content: it.draft_reply }); }
        catch (e) { r = { ok: false, error: String(e) }; }
      }
      results.push({ id: it.id, ok: !!(r && r.ok), sent_message_id: r && r.messageId, error: r && r.error });
    }
    await reportCsResults(base, token, results);
    const sent = results.filter(r => r.ok).length;
    await chrome.storage.local.set({ lastCsOutbox: Date.now(), lastCsOutboxResult: { sent, failed: results.length - sent } });
  } catch (e) {
    await chrome.storage.local.set({ lastCsOutbox: Date.now(), lastCsOutboxResult: { error: String(e) } });
  } finally {
    if (tempTab?.id != null) chrome.tabs.remove(tempTab.id).catch(() => {});
    csOutboxBusy = false;
  }
}
async function reportCsResults(base, token, results) {
  try {
    await fetch(`${base}/api/connector/cs/outbox`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ results }),
    });
  } catch (e) {}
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
