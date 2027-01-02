// AI-GATE 讀後台連接器 — content script（API 攔截版）
// 原理：各 OTA 後台是 SPA，訂單資料由前端打內部 JSON API 取得。此腳本在頁面注入
// inject.js 攔截那些 API 回應（唯讀），用通用啟發式從 JSON 找出訂單 → 推送到 AI-GATE。
// 完全不爬畫面、不改請求、不送表單。改版時若解析失敗，popup 可「匯出樣本」回報給開發者校準。

function detectPlatform() {
  const h = location.hostname;
  if (h.includes('booking.com')) return 'booking_com';
  if (h.includes('agoda.com')) return 'agoda';
  if (h.includes('trip.com') || h.includes('ctrip.com')) return 'trip_com';
  if (h.includes('asiayo.com')) return 'asiayo';
  if (h.includes('expediapartnercentral.com')) return 'expedia';
  return null;
}
const PLATFORM = detectPlatform();

// 載入即回報 + 全域錯誤攔截：確認 content.js 執行，並把 init 期間任何未捕捉錯誤回報出來，定位中止點。
let __bootVer = ''; try { __bootVer = chrome.runtime.getManifest().version; } catch (e) {}
function __csReport(extra) {
  try { chrome.runtime.sendMessage({ type: 'cs_debug', status: Object.assign({ source: 'page', ver: __bootVer, url: location.href, at: Date.now() }, extra) }).catch(() => {}); } catch (e) {}
}
try {
  if (PLATFORM === 'booking_com') {
    window.addEventListener('error', ev => __csReport({ err: String((ev && (ev.message || (ev.error && ev.error.message))) || ev) }));
    window.addEventListener('unhandledrejection', ev => __csReport({ rej: String((ev && ev.reason && (ev.reason.message || ev.reason)) || ev) }));
    __csReport({ boot: true });
  }
} catch (e) {}

// 各大平台抓單開關（預設開）；關閉時停止自動推送/自動載入，手動擷取仍可用
let OTA_ENABLED = true;
try {
  chrome.storage.local.get(['otaEnabled']).then(s => { OTA_ENABLED = s.otaEnabled !== false; }).catch(() => {});
  chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.otaEnabled) OTA_ENABLED = c.otaEnabled.newValue !== false; });
} catch (e) {}

// 注入頁面環境攔截器
try {
  const s = document.createElement('script');
  s.src = chrome.runtime.getURL('inject.js');
  (document.head || document.documentElement).appendChild(s);
  s.onload = () => s.remove();
} catch (e) {}

// 最近擷取的 API 回應（環形緩衝，供解析與匯出樣本）
const MAX_BUF = 200;
const buffer = [];    // { url, body, at }
const reqBuffer = []; // { url, method, body, headers } — 攔到的請求參數，供『下一頁』重打
const MAX_REQ = 60;

// 這兩個計時器變數必須在下方 message 監聽器之前宣告：監聽器會同步呼叫 scheduleParse/scheduleCsParse，
// 若訊息在其 let 宣告行執行前就到達，會觸發 TDZ「Cannot access before initialization」而讓整段腳本中止。
let parseTimer = null;
let csParseTimer = null;
let csOutboxTimer = null;   // 同理：startCsOutboxDriver() 在 init 就呼叫，須先宣告避免 TDZ
let agodaProbeTimer = null; // Agoda 訊息 API 探針（只在 agoda 平台用，回報攔到的 API 結構供定位）
let availProbeTimer = null;  // 房量寫入探針（Booking/Agoda/Trip 日曆頁，回報改房量的寫入請求結構供定位）
const CS_PLATFORMS = ['booking_com', 'agoda', 'trip_com'];  // 走客服管線的平台（須早宣告：init 的 startCsOutboxDriver 會用到，避免 TDZ）

window.addEventListener('message', ev => {
  const d = ev.data;
  if (!d) return;
  if (d.__aigate === 'aigate-capture') {
    buffer.push({ url: d.url, body: d.body, at: Date.now() });
    while (buffer.length > MAX_BUF) buffer.shift();
    scheduleParse();
    scheduleCsParse();
    scheduleAgodaProbe();
    scheduleAvailProbe();
  } else if (d.__aigate_req === 'aigate-capture') {
    reqBuffer.push({ url: d.url, method: d.method, body: d.body, headers: d.headers });
    while (reqBuffer.length > MAX_REQ) reqBuffer.shift();
  }
});

// ───────── Agoda 訊息 API 探針：回報攔到的 API 結構（只有鍵名與型別，不含內容值）供定位收件匣端點 ─────────
function agodaTypeOf(v) { if (v === null) return 'null'; if (Array.isArray(v)) return 'array'; return typeof v; }
function agodaShape(v, depth) {
  const t = agodaTypeOf(v);
  if (depth <= 0) return t;
  if (t === 'array') return { type: 'array', len: v.length, of: v.length ? agodaShape(v[0], depth - 1) : null };
  if (t === 'object') { const o = {}; for (const k of Object.keys(v).slice(0, 30)) o[k] = agodaShape(v[k], depth - 1); return o; }
  return t;   // 不回傳實際字串/數值，避免個資
}
// 分類用取樣：只取可辨別「客人 vs 房東」的列舉值與旗標（origin / messsageType / 角色 / 未讀），
// 絕不含訊息內容或參與者姓名（參與者只取鍵名與 role/type 類欄位值）。
function agodaPickMsg(m) {
  if (!m || typeof m !== 'object') return null;
  return { origin: m.origin, type: m.messsageType, senderId: m.senderId, hasContent: !!(m.content && String(m.content).trim()), modified: typeof m.modified === 'string' };
}
function agodaPickPart(p) {
  if (!p || typeof p !== 'object') return null;
  const o = { keys: Object.keys(p) };
  for (const k of Object.keys(p)) { if (/type|role|kind|isHost|isGuest|participant|origin|^id$|memberId/i.test(k)) { const v = p[k]; if (['string', 'number', 'boolean'].includes(typeof v)) o[k] = v; } }
  return o;
}
// 送出請求探針：回報攔到的 /chat/ POST 請求的端點與 body 結構（鍵名/型別，不含內容值），供定位送出端點
function agodaReqSample() {
  const out = [];
  for (const r of reqBuffer) {
    const u = String(r?.url || '');
    if (!/\/chat\//i.test(u)) continue;
    if (!/post|put/i.test(String(r?.method || ''))) continue;
    let body = r.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) {} }
    out.push({ url: u.split('?')[0], method: r.method, bodyShape: agodaShape(body, 4), headerKeys: r.headers ? Object.keys(r.headers) : [] });
  }
  return out.slice(-12);
}
// Ctrip 分類取樣：members 角色(isSelf/roleType)、sender 與 messageBody 的鍵名（不含訊息內容/暱稱）
function tripChatSample() {
  const out = {};
  for (const item of buffer) {
    const b = item && item.body; if (!b || typeof b !== 'object') continue;
    const u = String(item.url || '');
    if (/\/getImGroupListV2/i.test(u) && Array.isArray(b.groupList)) {
      out.groups = b.groupList.slice(0, 8).map(g => ({
        keys: Object.keys(g || {}),
        groupId: typeof g.groupId, unreadCount: g.unreadCount, sessionType: g.sessionType, bizType: g.bizType,
        isFinished: g.isFinished, disableSendMessage: g.disableSendMessage, supportRead: g.supportRead, aiUnreadCount: g.aiUnreadCount,
        orderInfoKeys: Object.keys(g.orderInfo || {}),
      }));
    }
    if (/\/queryMessageListV2/i.test(u)) {
      const mem = (b.members && typeof b.members === 'object') ? b.members : {};
      out.memberRoles = Object.values(mem).slice(0, 8).map(m => ({ isSelf: m && m.isSelf, roleType: m && m.roleType, keys: Object.keys(m || {}) }));
      const msgs = Array.isArray(b.messages) ? b.messages : [];
      out.messages = msgs.slice(-6).map(m => ({
        messageType: m && m.messageType, moduleType: m && m.moduleType, bizType: m && m.bizType,
        senderKeys: Object.keys((m && m.sender) || {}),
        sender: (m && m.sender && typeof m.sender === 'object') ? { uid: m.sender.uid, isSelf: m.sender.isSelf, roleType: m.sender.roleType } : m && m.sender,
        bodyKeys: Object.keys((m && m.messageBody) || {}),
        createTime: typeof (m && m.createTime),
      }));
    }
  }
  return out;
}
// Ctrip 送出請求探針：回報攔到的 IM(24521)/send 類 POST 請求端點與 body 結構（鍵名/型別，不含內容值），供定位送出端點
function tripReqSample() {
  const out = [];
  for (const r of reqBuffer) {
    const u = String(r?.url || '');
    if (!/post|put/i.test(String(r?.method || ''))) continue;
    if (!/24521|sendMessage|sendImMessage|\/im\/|imsend/i.test(u)) continue;
    let body = r.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) {} }
    out.push({ url: u.split('?')[0], method: r.method, bodyShape: agodaShape(body, 4), headerKeys: r.headers ? Object.keys(r.headers) : [] });
  }
  return out.slice(-12);
}
function agodaChatSample() {
  const out = {};
  for (const item of buffer) {
    const b = item && item.body; if (!b || typeof b !== 'object') continue;
    const u = String(item.url || '');
    if (u.includes('/chat/searchConversations') && Array.isArray(b.conversations)) {
      out.conversations = b.conversations.slice(0, 8).map(c => ({
        bookingId: c.bookingId, hasUnread: c.hasUnreadMessages, isClosed: c.isClosed, bookingStatus: c.bookingStatus,
        convKeys: Object.keys(c),
        nMsg: Array.isArray(c.messages) ? c.messages.length : 0,
        lastMsg: Array.isArray(c.messages) && c.messages.length ? agodaPickMsg(c.messages[c.messages.length - 1]) : null,
        participants: Array.isArray(c.participants) ? c.participants.map(agodaPickPart) : null,
      }));
      out.lastMessageType = b.lastMessageType;
    }
    if (u.includes('/chat/getConversationMessages') && Array.isArray(b.messages)) {
      out.openMessages = b.messages.slice(-6).map(agodaPickMsg);
      const pm = (b.participants && typeof b.participants === 'object') ? b.participants : {};
      const parts = []; for (const arr of Object.values(pm)) { if (Array.isArray(arr)) for (const p of arr) parts.push(p); }
      out.openParticipants = parts.slice(0, 8).map(agodaPickPart);
    }
  }
  return out;
}
function runAgodaProbe() {
  try {
    if ((PLATFORM !== 'agoda' && PLATFORM !== 'trip_com') || !alive()) return;
    const byUrl = new Map();
    for (const item of buffer) {
      const b = item && item.body;
      if (!b || typeof b !== 'object') continue;
      byUrl.set(String(item.url || '').split('?')[0], agodaShape(b, 3));   // 後到覆蓋，保留最新結構
    }
    const probe = [...byUrl.entries()].slice(-40).map(([url, shape]) => ({ url, shape }));
    let ver = ''; try { ver = chrome.runtime.getManifest().version; } catch (e) {}
    const extra = PLATFORM === 'trip_com' ? { tripSample: tripChatSample(), tripReqSample: tripReqSample() } : { chatSample: agodaChatSample(), reqSample: agodaReqSample() };
    chrome.runtime.sendMessage({ type: 'cs_debug', status: Object.assign({ source: PLATFORM, ver, url: location.href, probeN: buffer.length, probe, at: Date.now() }, extra) }).catch(() => {});
  } catch (e) {}
}
function scheduleAgodaProbe() {
  if (PLATFORM !== 'agoda' && PLATFORM !== 'trip_com') return;
  clearTimeout(agodaProbeTimer);
  agodaProbeTimer = setTimeout(runAgodaProbe, 2500);
}

// ───────── 房量寫入探針：回報各平台「改房量/房況」的寫入請求（端點＋body 結構，不含值）供定位寫入端點 ─────────
// 跨 OTA 房量同步（channel manager，給沒接 PMS 的業者）第一步：先抓到各平台存檔房量的 API。
const AVAIL_URL_RE = /avail|inventory|calendar|roomstatus|room_status|allotment|\/ari\b|bulk|saverate|saveroom|updateroom|setroom|roomrate|hotelroom|rateplan|occupanc|closeout|stopsell|房量|房態/i;
const AVAIL_KEY_RE = /avail|inventory|allotment|roomstatus|roomnum|roomcount|quota|closeout|stopsell|bookable|openclose|status/i;
function availLooksWrite(url, body) {
  if (AVAIL_URL_RE.test(String(url || ''))) return true;
  if (body && typeof body === 'object') {
    const keys = Object.keys(body).join(' ');
    if (AVAIL_KEY_RE.test(keys)) return true;
  }
  return false;
}
function availReqSample() {
  const out = [];
  for (const r of reqBuffer) {
    if (!/post|put|patch/i.test(String(r?.method || ''))) continue;
    let body = r.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) {} }
    if (!availLooksWrite(r.url, body)) continue;
    out.push({ url: String(r.url || '').split('?')[0], method: r.method, bodyShape: agodaShape(body, 5), headerKeys: r.headers ? Object.keys(r.headers) : [] });
  }
  return out.slice(-15);
}
function runAvailProbe() {
  try {
    if (!CS_PLATFORMS.includes(PLATFORM) || !alive()) return;
    const sample = availReqSample();
    if (!sample.length) return;                 // 沒抓到房量寫入請求就不回報，避免蓋掉舊樣本
    let ver = ''; try { ver = chrome.runtime.getManifest().version; } catch (e) {}
    chrome.runtime.sendMessage({ type: 'cs_debug', status: { source: PLATFORM + '_avail', ver, url: location.href, availReqSample: sample, at: Date.now() } }).catch(() => {});
  } catch (e) {}
}
function scheduleAvailProbe() {
  if (!CS_PLATFORMS.includes(PLATFORM)) return;
  clearTimeout(availProbeTimer);
  availProbeTimer = setTimeout(runAvailProbe, 2800);
}

// ───────── 解析規則：內建預設，啟動時向 AI-GATE 抓最新（平台改版免重載外掛）─────────
const DEFAULT_RULES = {
  version: 0,
  field: {
    id: '(reservation|booking|confirmation|order)[_\\s]*(id|no|number|code)|^id$|reserveid|resid',
    name: 'guest.*name|customer.*name|booker|travel|contact.*name|^name$|guestname',
    room: 'room.*(name|type)|roomtype|room_?name|unit.*name|property.*name|accommodation',
    checkin: 'check.?in|arrival|arrivaldate|start.*date|from.*date|checkindate|date.*in',
    checkout: 'check.?out|depart|departure|end.*date|to.*date|checkoutdate|date.*out',
    price: 'total.*(price|amount|rate|charge)|grand.*total|amount|price|revenue|payout|totalprice',
    guests: 'guest.*(count|number|qty)|occupancy|adults|persons|pax|num.*guest|numguests',
    status: 'status|state|cancell|reservationstatus',
  },
  cancel: '取消|cancel|退订|退訂|refund|void',
  idShape: '[A-Za-z]?\\d{6,}',
};

let FIELD = {};
let reCancel = /取消|cancel|退订|退訂|refund/i;
let reIdShape = /[A-Za-z]?\d{6,}/;
function applyRules(rules) {
  try {
    const f = rules.field || {};
    FIELD = {
      id: new RegExp(f.id, 'i'), name: new RegExp(f.name, 'i'), room: new RegExp(f.room, 'i'),
      checkin: new RegExp(f.checkin, 'i'), checkout: new RegExp(f.checkout, 'i'),
      price: new RegExp(f.price, 'i'), guests: new RegExp(f.guests, 'i'), status: new RegExp(f.status, 'i'),
    };
    reCancel = new RegExp(rules.cancel, 'i');
    reIdShape = new RegExp(rules.idShape);
  } catch (e) { applyRules(DEFAULT_RULES); }
}
applyRules(DEFAULT_RULES);

// 從伺服器抓規則（apiBase 來自 popup 設定），成功即覆蓋並快取；失敗用快取或預設。
async function loadRules() {
  try {
    const s = await chrome.storage.local.get(['apiBase', 'rulesCache']);
    if (s.rulesCache && s.rulesCache.field) applyRules(s.rulesCache);
    if (!s.apiBase) return;
    const res = await fetch(`${s.apiBase.replace(/\/$/, '')}/api/connector/booking/rules`, { cache: 'no-store' });
    if (!res.ok) return;
    const rules = await res.json();
    if (rules && rules.field) { applyRules(rules); chrome.storage.local.set({ rulesCache: rules }).catch(() => {}); }
  } catch (e) {}
}
loadRules();
startCsOutboxDriver();   // 客服出站：由本頁定時請背景跑（不依賴背景 alarm）
try { if (PLATFORM === 'booking_com') __csReport({ phase: 'init-done' }); } catch (e) {}

const reDate = /\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/;
const looksDate = v => typeof v === 'string' && reDate.test(v);
function toYmd(v) {
  if (v == null) return '';
  const s = String(v);
  const m = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const d = new Date(s);
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}
function toNum(v) { const n = String(v ?? '').replace(/[^\d.]/g, ''); return n ? parseFloat(n) : null; }
// 在一個物件（可含一層巢狀）裡依欄位名找值
function findField(obj, re, depth = 2) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (re.test(k) && (v == null || typeof v !== 'object')) return v;
  }
  if (depth > 0) for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const r = findField(v, re, depth - 1);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}
function objHasReservationShape(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  const ci = findField(o, FIELD.checkin);
  const co = findField(o, FIELD.checkout);
  const hasDate = looksDate(ci) || looksDate(co);
  const id = findField(o, FIELD.id);
  const name = findField(o, FIELD.name);
  return hasDate && (id != null || name != null);
}
// 房型名稱：先直接找；找不到再找巢狀陣列（如 Booking 的 rooms[].name、roomReservations[].roomType）
function findRoomName(o) {
  const direct = findField(o, FIELD.room);
  if (direct != null && String(direct).trim()) return direct;
  for (const k of Object.keys(o)) {
    if (/room|unit|accommodation/i.test(k) && Array.isArray(o[k]) && o[k].length) {
      const el = o[k][0];
      if (el && typeof el === 'object') {
        const rn = findField(el, FIELD.room) ?? el.name ?? el.roomName ?? el.type;
        if (rn != null && String(rn).trim()) return rn;
      } else if (typeof el === 'string' && el.trim()) return el;
    }
  }
  return undefined;
}
// 金額：排除佣金/稅費,優先總額欄位,物件取其 amount/value/formatted；候選取最大(通常是總額)。
function moneyOf(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v || null;
  if (typeof v === 'object') return moneyOf(v.amount ?? v.value ?? v.total ?? v.formatted);
  const n = String(v).replace(/[^\d.]/g, ''); return n ? parseFloat(n) : null;
}
const reBadMoney = /commission|fee|tax|佣金|手續|服務費|gap|discount|deposit|refund|markup|per.?night|dailyrate/i;
const rePreferMoney = /total.*(price|amount|rate|charge)|grand.?total|totalprice|order.?amount|sellinclusive|inclusive|^price$|^amount$|^total$|totalsaleprice|totalcostprice/i;
function findPrice(o) {
  const cands = [];
  (function walk(node, depth) {
    if (!node || typeof node !== 'object' || depth > 3) return;
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (reBadMoney.test(k)) continue; // 跳過佣金/稅費整個子樹
      if (rePreferMoney.test(k)) { const n = moneyOf(v); if (n) cands.push(n); }
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, depth + 1);
    }
  })(o, 0);
  if (cands.length) return Math.max(...cands);
  const fb = findField(o, FIELD.price); return moneyOf(fb);
}
function normalize(o) {
  const ci = toYmd(findField(o, FIELD.checkin));
  if (!ci) return null;
  let co = toYmd(findField(o, FIELD.checkout));
  if (!co || co <= ci) co = new Date(new Date(ci).getTime() + 86400000).toISOString().slice(0, 10);
  const idRaw = findField(o, FIELD.id);
  const confirmation_id = (String(idRaw ?? '').match(reIdShape) || [''])[0];
  if (!confirmation_id) return null;
  const statusRaw = String(findField(o, FIELD.status) ?? '');
  const name = findField(o, FIELD.name);
  const room = findRoomName(o);
  return {
    platform: PLATFORM,
    confirmation_id,
    guest_name: (name != null ? String(name).trim() : '') || null,
    room_name: (room != null ? String(room).trim() : '') || null,
    check_in: ci,
    check_out: co,
    total_price: findPrice(o),
    num_guests: toNum(findField(o, FIELD.guests)),
    status: reCancel.test(statusRaw) ? 'cancelled' : 'confirmed',
  };
}
// 深走 JSON，找出所有「像訂單的物件」
function walk(node, out, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (Array.isArray(node)) {
    for (const o of node) { if (objHasReservationShape(o)) { const n = normalize(o); if (n) out.push(n); } }
    for (const v of node) walk(v, out, depth + 1);
  } else {
    if (objHasReservationShape(node)) { const n = normalize(node); if (n) out.push(n); }
    for (const k of Object.keys(node)) walk(node[k], out, depth + 1);
  }
}
function extractAll() {
  const out = [];
  for (const item of buffer) { try { walk(item.body, out); } catch (e) {} }
  const map = new Map();
  for (const r of out) map.set(r.confirmation_id, r); // 去重，保留最後
  return [...map.values()];
}

// ───────── 自動推送（去重、節流）─────────
let sentKeys = new Set();
function scheduleParse() {
  clearTimeout(parseTimer);
  parseTimer = setTimeout(() => pushNew(false), 2500);
}
function alive() { try { return !!chrome.runtime?.id } catch { return false } }
// 回報目前訂單頁網址給背景（供背景自動開分頁抓單）。只在確認攔到訂單列表 API 後回報，
// 確保記到的是真正的訂單頁，不是登入頁或其他頁。
let reportedUrl = '';
function reportOrderPage() {
  try {
    if (!PLATFORM || !alive()) return;
    const url = location.href;
    if (url === reportedUrl) return;
    const spec = LIST_API[PLATFORM];
    const hasList = !!spec && (buffer.some(b => spec.match.test(b.url || '')) || reqBuffer.some(r => spec.match.test(r.url || '')));
    if (!hasList) return;
    reportedUrl = url;
    chrome.runtime.sendMessage({ type: 'order_page', platform: PLATFORM, url }).catch(() => {});
  } catch (e) {}
}
// ───────── 客服入站：讀 Booking 收件匣的「客人訊息」推送到 AI-GATE（擬稿，不自動送）─────────
// Booking 訊息走 GraphQL：收件匣列表 data.chatConversation.listConversations、
// 單一對話 data.chatConversation.singleConversation。只擷取 sender=GUEST 的訊息。
// 收集某個「對話」物件上所有可當關聯鍵的字串（conversationId / id / reservationId 等），
// 用來把「開啟對話(singleConversation)」的歷史訊息，對應回收件匣清單已知的訂單號/姓名。
function convKeys(o) {
  const ks = [];
  if (!o || typeof o !== 'object') return ks;
  const push = v => { if (typeof v === 'string' && v) ks.push(v); };
  push(o.conversationId); push(o.id); push(o.reservationId);
  push(o.conversationReference?.id); push(o.conversationReference?.productId);
  push(o.attributes?.conversationId); push(o.attributes?.reservationId);
  return ks;
}
// 每個未回覆對話只產生「一則」待擬稿：把客人「最後一次回覆後連續傳的所有訊息」合併在一起，
// 讓 AI 綜合理解後只回一次（例如客人先說今晚付、再補交易編號/姓名 → 視為已付款，只回付款那件事）。
// 來源：開啟對話(singleConversation)有完整訊息串時用它合併；否則退回收件匣清單的最後一則。
function tval(c) { if (typeof c === 'number') return c; const t = Date.parse(c); return isNaN(t) ? 0 : t; }
function extractCsMessages() {
  // 1) 收件匣清單：身分對照 + 每對話最後一則（fallback）
  const idMap = new Map();
  const byRes = new Map();   // reservationId → 一則合併後的待擬稿
  for (const item of buffer) {
    const list = item?.body?.data?.chatConversation?.listConversations?.conversations;
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      const a = c.attributes || {}; if (!a.reservationId) continue;
      const ident = { reservationId: a.reservationId, guestName: a.guestName || '' };
      for (const k of convKeys({ ...c, ...a })) idMap.set(k, ident);
      const lm = c.lastMessage;
      // 未回覆以 Booking 自己的旗標 flags.isReplyNeeded 為準（而非「最後是不是客人」），
      // 才能涵蓋「我方最後發言但 Booking 仍判需回覆」的對話，與收件匣「未回覆」清單一致。
      const replyNeeded = c.flags?.isReplyNeeded === true;
      if (replyNeeded && lm && ((lm.content && lm.content.trim()) || lm.messageId)) {
        const mid = lm.messageId || ('lm:' + a.reservationId + ':' + (lm.content || '').length);
        byRes.set(a.reservationId, { ...ident, messageId: mid, content: lm.content || '', created: lm.created || lm.time || '', sender: lm.sender?.participantType || 'GUEST', grouped: false, replyNeeded: true });
      }
    }
  }
  // 2) 開啟的對話：合併「最後一則我方(PARTNER)之後」客人連續傳的所有訊息（覆蓋 fallback）
  for (const item of buffer) {
    const sc = item?.body?.data?.chatConversation?.singleConversation;
    const msgs = sc?.messages;
    if (!Array.isArray(msgs) || !msgs.length) continue;
    let ident = null;
    const a = sc.conversation?.attributes || {};
    if (a.reservationId) ident = { reservationId: a.reservationId, guestName: a.guestName || '' };
    else for (const k of convKeys({ ...(sc.conversation || {}), ...a })) { if (idMap.has(k)) { ident = idMap.get(k); break; } }
    if (!ident) continue;
    const sorted = msgs.slice().sort((x, y) => tval(x.created) - tval(y.created));
    let start = 0;
    for (let i = sorted.length - 1; i >= 0; i--) {
      const pt = sorted[i]?.sender?.participantType;
      if (pt && pt !== 'GUEST') { start = i + 1; break; }   // 最後一則我方回覆之後才算未回覆
    }
    const tail = sorted.slice(start).filter(m => m?.sender?.participantType === 'GUEST' && m.messageId);
    if (!tail.length) continue;
    const last = tail[tail.length - 1];
    const combined = tail.map(m => (m.content || '').trim()).filter(Boolean).join('\n');
    byRes.set(ident.reservationId, { reservationId: ident.reservationId, guestName: ident.guestName, messageId: last.messageId, content: combined, created: last.created || '', sender: 'GUEST', grouped: tail.length > 1, replyNeeded: true });
  }
  return [...byRes.values()];
}
// 收件匣清單中「Booking 判定不需回覆(isReplyNeeded=false)」的訂單號 → 供伺服器把其舊草稿標為已忽略
function extractRepliedReservations() {
  const set = new Set();
  for (const item of buffer) {
    const list = item?.body?.data?.chatConversation?.listConversations?.conversations;
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      const a = c.attributes || {};
      if (a.reservationId && c.flags && c.flags.isReplyNeeded === false) set.add(a.reservationId);
    }
  }
  return [...set];
}

// ───────── Agoda 客服擷取（chat 服務：searchConversations 清單）─────────
// 發話者以 senderId 前綴判斷：host: / guest: / agoda:(系統/機器人)。
function agodaSenderRole(sid) { const s = String(sid || '').toLowerCase(); if (s.startsWith('guest')) return 'guest'; if (s.startsWith('host')) return 'host'; return 'other'; }
// 純致謝/告知（非提問）→ 不主動建草稿（客人沒問問題不用主動回覆）
function agodaLooksNoReplyNeeded(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/[?？]/.test(t)) return false;                       // 有問號 → 視為提問
  if (t.length > 25) return false;                          // 稍長 → 當作有內容需看
  return /^(謝謝|感謝|thanks|thank you|thx|好的?|收到|ok|okay|了解|沒問題|👍|🙏|讚)[\s!！。.~]*$/i.test(t);
}
// 以 getBookingAndPropertyDetails 建 bookingId → 客人姓名
function agodaGuestNames() {
  const map = {};
  for (const item of buffer) {
    if (!String(item.url || '').includes('/chat/getBookingAndPropertyDetails')) continue;
    const arr = item?.body?.bookingAndPropertyDetails;
    if (!Array.isArray(arr)) continue;
    for (const d of arr) { if (d && d.bookingId != null) { const n = `${d.guestFirstName || ''} ${d.guestLastName || ''}`.trim(); if (n) map[String(d.bookingId)] = n; } }
  }
  return map;
}
function extractAgodaCsMessages() {
  const names = agodaGuestNames();
  const byRes = new Map();
  for (const item of buffer) {
    if (!String(item.url || '').includes('/chat/searchConversations')) continue;
    const convs = item?.body?.conversations;
    if (!Array.isArray(convs)) continue;
    for (const c of convs) {
      if (!c || c.bookingId == null || c.isClosed) continue;
      const msgs = Array.isArray(c.messages) ? c.messages : [];
      if (!msgs.length) continue;
      const last = msgs[msgs.length - 1];
      if (agodaSenderRole(last?.senderId) !== 'guest') continue;         // 只有客人最後發言才需回覆
      if (last?.messsageType && last.messsageType !== 'Regular') continue; // 略過排程/系統訊息
      const content = String(last?.content || '').trim();
      if (!content || agodaLooksNoReplyNeeded(content)) continue;         // 沒提問不主動回覆
      const rid = String(c.bookingId);
      byRes.set(rid, { reservationId: rid, guestName: names[rid] || '', messageId: String(last.id || ('agoda:' + rid + ':' + content.length)), content, created: '', sender: 'GUEST', replyNeeded: true });
    }
  }
  return [...byRes.values()];
}
// Agoda「最後發言非客人(host/系統)」的 bookingId → 供伺服器清掉舊草稿
function extractAgodaReplied() {
  const set = new Set();
  for (const item of buffer) {
    if (!String(item.url || '').includes('/chat/searchConversations')) continue;
    const convs = item?.body?.conversations;
    if (!Array.isArray(convs)) continue;
    for (const c of convs) {
      if (!c || c.bookingId == null) continue;
      const msgs = Array.isArray(c.messages) ? c.messages : [];
      const last = msgs.length ? msgs[msgs.length - 1] : null;
      if (c.isClosed || (last && agodaSenderRole(last.senderId) !== 'guest')) set.add(String(c.bookingId));
    }
  }
  return [...set];
}

// ───────── Ctrip 客服擷取（ebooking IM：getImGroupListV2 清單、queryMessageListV2 訊息）─────────
// 角色以 members[sender.uid].roleType 判斷（guest/hotel/robot/other）；文字在 messageBody.messageText。
function tripMsgText(m) { const b = m && m.messageBody; return (b && typeof b.messageText === 'string') ? b.messageText.trim() : ''; }
function tripIsTextMsg(m) { const b = m && m.messageBody; return !!(b && b.messageText && !b.actionCode); }  // 排除訂單/動作卡
// 建立 groupId → { uid:roleType } 與 groupId → messages[]（來自已開啟對話 queryMessageListV2）
function tripOpenedByGroup() {
  const roles = {}, msgs = {};
  for (const item of buffer) {
    if (!/\/queryMessageListV2/i.test(String(item.url || ''))) continue;
    const b = item.body; if (!b || !Array.isArray(b.messages) || !b.messages.length) continue;
    const gid = b.messages[0].groupId; if (!gid) continue;
    const mem = (b.members && typeof b.members === 'object') ? b.members : {};
    const rm = {}; for (const [uid, m] of Object.entries(mem)) rm[uid] = (m && m.roleType) || '';
    roles[gid] = rm; msgs[gid] = b.messages;
  }
  return { roles, msgs };
}
// 合併「最後一則我方(hotel)之後」客人連續的文字訊息
function tripTailGuestText(roleMap, messages) {
  const sorted = messages.slice().sort((a, b) => (a.createTime || 0) - (b.createTime || 0));
  let start = 0;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const role = roleMap[sorted[i]?.sender?.uid];
    if (role === 'hotel') { start = i + 1; break; }
  }
  const tail = sorted.slice(start).filter(m => roleMap[m?.sender?.uid] === 'guest' && tripIsTextMsg(m));
  if (!tail.length) return null;
  const last = tail[tail.length - 1];
  return { messageId: String(last.messageBody?.messageId || last.messageId || ''), content: tail.map(tripMsgText).filter(Boolean).join('\n') };
}
function extractTripCsMessages() {
  const { roles, msgs } = tripOpenedByGroup();
  const byRes = new Map();
  for (const item of buffer) {
    if (!/\/getImGroupListV2/i.test(String(item.url || ''))) continue;
    const groups = item?.body?.groupList;
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      const orderId = g && g.orderInfo && g.orderInfo.orderId;
      if (!orderId) continue;                                  // 無訂單號（Ctrip 客服群組）跳過
      if (!(Number(g.unreadCount) > 0)) continue;              // 以未讀當「客人有新訊息需回覆」
      let messageId = String(g.lastMessageId || ('trip:' + orderId)), content = '';
      if (roles[g.groupId] && Array.isArray(msgs[g.groupId])) {
        const t = tripTailGuestText(roles[g.groupId], msgs[g.groupId]);
        if (t && t.content) { content = t.content; if (t.messageId) messageId = t.messageId; }
      }
      if (!content) content = String(g.lastMessageTitle || '').trim();   // 退回清單最後訊息預覽
      if (!content || agodaLooksNoReplyNeeded(content)) continue;        // 客人沒提問不主動回覆
      byRes.set(String(orderId), { reservationId: String(orderId), guestName: String(g.title || ''), messageId, content, created: '', sender: 'GUEST', replyNeeded: true });
    }
  }
  return [...byRes.values()];
}
// Ctrip「未讀=0（客人沒有待回覆新訊息）」的訂單號 → 供伺服器清掉舊草稿
function extractTripReplied() {
  const set = new Set();
  for (const item of buffer) {
    if (!/\/getImGroupListV2/i.test(String(item.url || ''))) continue;
    const groups = item?.body?.groupList;
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      const orderId = g && g.orderInfo && g.orderInfo.orderId;
      if (orderId && !(Number(g.unreadCount) > 0)) set.add(String(orderId));
    }
  }
  return [...set];
}

// ───────── 全部對話（含已回覆）：供收件匣列出所有對話，不只未回覆 ─────────
// 每個對話回報最後一則：{ reservationId, guestName, lastText, lastSender('GUEST'|'HOST'), lastAt, lastMessageId }
function extractAllConvsBooking() {
  const byRes = new Map();
  for (const item of buffer) {
    const list = item?.body?.data?.chatConversation?.listConversations?.conversations;
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      const a = c.attributes || {}; if (!a.reservationId) continue;
      const lm = c.lastMessage; if (!lm) continue;
      const sender = (lm.sender?.participantType === 'GUEST') ? 'GUEST' : 'HOST';
      const mid = lm.messageId || ('lm:' + a.reservationId + ':' + (lm.content || '').length);
      byRes.set(a.reservationId, { reservationId: a.reservationId, guestName: a.guestName || '', lastText: lm.content || '', lastSender: sender, lastAt: lm.created || lm.time || '', lastMessageId: mid });
    }
  }
  return [...byRes.values()];
}
function extractAllConvsAgoda() {
  const names = agodaGuestNames(); const byRes = new Map();
  for (const item of buffer) {
    if (!String(item.url || '').includes('/chat/searchConversations')) continue;
    const convs = item?.body?.conversations;
    if (!Array.isArray(convs)) continue;
    for (const c of convs) {
      if (!c || c.bookingId == null) continue;
      const msgs = Array.isArray(c.messages) ? c.messages : [];
      const last = msgs.length ? msgs[msgs.length - 1] : null;
      const rid = String(c.bookingId);
      const sender = (last && agodaSenderRole(last.senderId) === 'guest') ? 'GUEST' : 'HOST';
      byRes.set(rid, { reservationId: rid, guestName: names[rid] || '', lastText: String(last?.content || ''), lastSender: sender, lastAt: '', lastMessageId: String((last && last.id) || ('agoda:' + rid)) });
    }
  }
  return [...byRes.values()];
}
function extractAllConvsTrip() {
  const byRes = new Map();
  for (const item of buffer) {
    if (!/\/getImGroupListV2/i.test(String(item.url || ''))) continue;
    const groups = item?.body?.groupList;
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      const orderId = g && g.orderInfo && g.orderInfo.orderId;
      if (!orderId) continue;
      const unread = Number(g.unreadCount) > 0;   // 有未讀＝客人最後發言(未回覆)；否則視為已回覆
      byRes.set(String(orderId), { reservationId: String(orderId), guestName: String(g.title || ''), lastText: String(g.lastMessageTitle || ''), lastSender: unread ? 'GUEST' : 'HOST', lastAt: '', lastMessageId: String(g.lastMessageId || ('trip:' + orderId)) });
    }
  }
  return [...byRes.values()];
}
function extractAllConversations() {
  return PLATFORM === 'trip_com' ? extractAllConvsTrip() : PLATFORM === 'agoda' ? extractAllConvsAgoda() : extractAllConvsBooking();
}

let sentCsKeys = new Map();   // key → 最後送出時間(ms)；去重有時效，避免曾失敗的訊息被永久壓住
let lastConvSig = '';         // 最後送出的「全部對話」簽章；相同就不重送整份清單
const CS_RESEND_TTL = 120000; // 2 分鐘後同一則未回覆可再送一次，讓伺服器端暫時失敗能自癒
// 記住 Booking 訊息頁網址，供背景無分頁時自動開啟送出草稿
let reportedCsUrl = '';
function reportCsPage() {
  try {
    if (PLATFORM !== 'booking_com' || !alive()) return;
    const url = location.href;
    if (url === reportedCsUrl) return;
    reportedCsUrl = url;
    chrome.runtime.sendMessage({ type: 'cs_page', platform: PLATFORM, url }).catch(() => {});
  } catch (e) {}
}
function scheduleCsParse() {
  if (!CS_PLATFORMS.includes(PLATFORM)) return;   // 支援 Booking / Agoda / Trip 訊息
  if (PLATFORM === 'booking_com') {
    reportCsPage();
    csDiag();
  }
  runCsOutbox().catch(() => {});                // 有對話活動時順便跑一次出站（Booking / Agoda / Trip）
  clearTimeout(csParseTimer);
  csParseTimer = setTimeout(pushCsMessages, 2600);
}
function pushCsMessages() {
  // 客服入站獨立於「各大平台抓單」開關：客人訊息一定要能讀進來擬稿
  if (!alive() || !CS_PLATFORMS.includes(PLATFORM)) return 0;
  try {
    const replied = PLATFORM === 'agoda' ? extractAgodaReplied() : PLATFORM === 'trip_com' ? extractTripReplied() : extractRepliedReservations();
    // 去重鍵含內容長度：合併後內容變了（客人又多傳）就會重送，讓伺服器更新該對話草稿
    const key = m => m.messageId + '|' + (m.content || '').length;
    const now = Date.now();
    const parsed = PLATFORM === 'agoda' ? extractAgodaCsMessages() : PLATFORM === 'trip_com' ? extractTripCsMessages() : extractCsMessages();
    const fresh = parsed.filter(m => { const t = sentCsKeys.get(key(m)); return !t || (now - t) > CS_RESEND_TTL; });
    if (fresh.length) fresh.forEach(m => sentCsKeys.set(key(m), now));
    // 全部對話（含已回覆）：變動時才帶上，避免每輪重送整份清單
    const allConvs = extractAllConversations();
    const sig = allConvs.map(c => c.reservationId + ':' + c.lastMessageId).join('|');
    const convChanged = sig && sig !== lastConvSig;
    const convs = convChanged ? allConvs : [];
    if (fresh.length || replied.length || convs.length) {
      chrome.runtime.sendMessage({ type: 'cs_messages', platform: PLATFORM, messages: fresh, replied, conversations: convs }).catch(() => {});
      if (convChanged) lastConvSig = sig;
    }
    return fresh.length;
  } catch (e) { return 0; }
}
// 出站由「本頁 content.js」親自執行：向背景拿待送清單（背景做 fetch 避 CORS）→ 本頁 csSend
// 送出 → 交背景回報。不需要背景跨分頁找就緒分頁（避免『找不到可用的 Booking 分頁』）。
let csOutboxRunning = false;
let lastOutbox = null;   // 最後一次出站結果，讓每次 csDiag 都帶著（不被入站回報覆蓋掉）
async function runCsOutbox() {
  if (csOutboxRunning) return;
  if (!alive() || !CS_PLATFORMS.includes(PLATFORM)) { lastOutbox = { skip: 'not-ready', t: Date.now() }; csDiag(); return; }
  // 就緒條件：Booking＝有訊息 graphql 的訊息頁；Agoda/Trip＝已攔到送訊模板（＝訊息頁且曾送過）
  if (PLATFORM === 'booking_com') {
    if (looksLoggedOut()) { lastOutbox = { skip: 'not-ready', t: Date.now() }; csDiag(); return; }
    if (!latestGraphqlUrl()) { lastOutbox = { skip: 'no-graphql', t: Date.now() }; csDiag(); return; }
  } else if (PLATFORM === 'agoda') {
    if (!findAgodaSendTemplate()) { lastOutbox = { skip: 'no-send-template', t: Date.now() }; return; }
  } else if (PLATFORM === 'trip_com') {
    if (!findTripSendTemplate()) { lastOutbox = { skip: 'no-send-template', t: Date.now() }; return; }
  }
  csOutboxRunning = true;
  try {
    const claim = await chrome.runtime.sendMessage({ type: 'cs_outbox_claim', platform: PLATFORM }).catch(e => ({ ok: false, error: String(e) }));
    const items = claim && claim.ok && Array.isArray(claim.items) ? claim.items : [];
    if (!items.length) { lastOutbox = { claimed: 0, claimErr: (claim && claim.error) || null, t: Date.now() }; if (PLATFORM === 'booking_com') csDiag(); return; }
    const results = [];
    for (const it of items) {
      let r;
      try { r = PLATFORM === 'agoda' ? await agodaCsSend(it.reservation_id, it.draft_reply) : PLATFORM === 'trip_com' ? await tripCsSend(it.reservation_id, it.draft_reply) : await csSend(it.reservation_id, it.draft_reply); }
      catch (e) { r = { ok: false, error: String(e) }; }
      results.push({ id: it.id, ok: !!(r && r.ok), sent_message_id: r && r.messageId, error: r && r.error });
    }
    await chrome.runtime.sendMessage({ type: 'cs_outbox_report', results }).catch(() => {});
    lastOutbox = { claimed: items.length, sent: results.filter(r => r.ok).length, lastErr: (results.find(r => !r.ok) || {}).error || null, t: Date.now() };
    if (PLATFORM === 'booking_com') csDiag();
  } finally { csOutboxRunning = false; }
}
// 結構診斷：把 Booking 實際回傳的「對話」物件欄位名抓回來（只回欄位名/旗標，不含訊息內容），
// 用來確認未回覆判斷該看哪個欄位（reservationId / guestName / 回覆狀態旗標在哪）。
function csSample() {
  try {
    const flagKeys = o => Object.keys(o || {}).filter(k => /reply|unread|need|status|replied|answered/i.test(k));
    const flagVals = o => { const r = {}; for (const k of flagKeys(o)) { const v = o[k]; if (v === null || ['string','number','boolean'].includes(typeof v)) r[k] = v; } return r; };
    let lastList = null, lastSingle = null;
    for (const item of buffer) {
      const cc = item?.body?.data?.chatConversation;
      if (cc?.listConversations?.conversations) lastList = cc.listConversations;
      if (cc?.singleConversation) lastSingle = cc.singleConversation;
    }
    const sample = {};
    if (lastList?.conversations) {
      sample.listTopKeys = Object.keys(lastList);
      sample.list = lastList.conversations.slice(0, 6).map(c => ({
        keys: Object.keys(c),
        attrKeys: Object.keys(c.attributes || {}),
        resId: !!c.attributes?.reservationId,
        guestName: !!c.attributes?.guestName,
        lastSender: c.lastMessage?.sender?.participantType || null,
        lmKeys: Object.keys(c.lastMessage || {}),
        flags: Object.assign(flagVals(c), flagVals(c.attributes)),
        flagsRaw: (c.flags && typeof c.flags === 'object') ? c.flags : null,   // Booking 自己的對話旗標（含需回覆與否）
        lmFlagsRaw: (c.lastMessage?.flags && typeof c.lastMessage.flags === 'object') ? c.lastMessage.flags : null,
      }));
    }
    if (lastSingle) {
      sample.singleTopKeys = Object.keys(lastSingle);
      const conv = lastSingle.conversation || {};
      sample.single = {
        convKeys: Object.keys(conv),
        attrKeys: Object.keys(conv.attributes || {}),
        resId: !!conv.attributes?.reservationId,
        flags: Object.assign(flagVals(conv), flagVals(conv.attributes)),
        nMsgs: (lastSingle.messages || []).length,
        lastSenders: (lastSingle.messages || []).slice(-4).map(m => m?.sender?.participantType || null),
      };
    }
    return sample;
  } catch (e) { return { err: String(e) }; }
}
// 連接器狀態回報：讓「客服草稿」頁能看到連接器在幹嘛（版本/是否在Booking頁/抓到幾筆/出站結果）
function csDiag(extra) {
  try {
    if (PLATFORM !== 'booking_com' || !alive()) return;
    let listN = 0, singleN = 0;
    for (const item of buffer) {
      const cc = item?.body?.data?.chatConversation;
      if (cc?.listConversations?.conversations) listN += cc.listConversations.conversations.length;
      if (cc?.singleConversation?.messages) singleN += cc.singleConversation.messages.length;
    }
    let ver = ''; try { ver = chrome.runtime.getManifest().version; } catch (e) {}
    const status = Object.assign({ ver, url: location.href, ota: OTA_ENABLED, listN, singleN, outbox: lastOutbox, sample: csSample(), at: Date.now() }, extra || {});
    chrome.runtime.sendMessage({ type: 'cs_debug', status }).catch(() => {});
  } catch (e) {}
}
// csOutboxTimer 已在檔案前段宣告（避免 init 期間呼叫 startCsOutboxDriver 造成 TDZ）
function startCsOutboxDriver() {
  if (!CS_PLATFORMS.includes(PLATFORM) || csOutboxTimer) return;
  setTimeout(() => runCsOutbox().catch(() => {}), 6000);
  csOutboxTimer = setInterval(() => runCsOutbox().catch(() => {}), 25_000);
}

// ───────── 客服出站：在 Booking 訊息頁用 postFreeTextMessage 送出房東回覆（重放 GraphQL）─────────
const POST_FREE_TEXT_QUERY = 'mutation postFreeTextMessage($input: ChatPostFreeTextMessageInput!) {\n  chatMessage {\n    postFreeTextMessage(input: $input) {\n      message {\n        created\n        content\n        messageId\n        type\n        sender { participantType __typename }\n        __typename\n      }\n      __typename\n    }\n    __typename\n  }\n}\n';
function latestGraphqlUrl() {
  for (let i = buffer.length - 1; i >= 0; i--) { const u = buffer[i]?.url || ''; if (/\/dml\/graphql\.json/i.test(u)) return u; }
  for (let i = reqBuffer.length - 1; i >= 0; i--) { const u = reqBuffer[i]?.url || ''; if (/\/dml\/graphql\.json/i.test(u)) return u; }
  return null;
}
// 優先用「剛剛攔到的真實送出請求」當模板（query/actor/headers 最準），只替換文字與對話 id
function findSendTemplate() {
  for (let i = reqBuffer.length - 1; i >= 0; i--) {
    const r = reqBuffer[i]; const b = r?.body;
    if (b && b.operationName === 'postFreeTextMessage' && b.variables?.input) return r;
  }
  return null;
}
async function csSend(productId, content) {
  if (PLATFORM !== 'booking_com') return { ok: false, error: '僅支援 Booking' };
  if (!productId || !content) return { ok: false, error: '缺對話 id 或內容' };
  const tpl = findSendTemplate();
  const url = (tpl && tpl.url) || latestGraphqlUrl();
  if (!url) return { ok: false, error: '找不到 graphql 連線，請開著 Booking 訊息頁' };
  let bodyObj, headers = { 'content-type': 'application/json' };
  if (tpl && tpl.body) {
    bodyObj = JSON.parse(JSON.stringify(tpl.body));
    bodyObj.variables.input.content = String(content);
    bodyObj.variables.input.conversationReference = Object.assign(
      { productType: 'POST_BOOKING', verticalType: 'ACCOMMODATION' },
      bodyObj.variables.input.conversationReference || {}, { productId: String(productId) });
    bodyObj.variables.input.idempotency = String(productId) + '-' + Date.now();
    bodyObj.variables.input.attachmentIds = [];
    if (tpl.headers) headers = Object.assign({}, tpl.headers, { 'content-type': 'application/json' });
  } else {
    const hotelId = (url.match(/[?&]hotel_id=(\d+)/) || [])[1] || '';
    bodyObj = { operationName: 'postFreeTextMessage', variables: { input: {
      conversationReference: { productId: String(productId), productType: 'POST_BOOKING', verticalType: 'ACCOMMODATION' },
      actor: { actorId: hotelId, actorType: 'HOTEL' },
      idempotency: String(productId) + '-' + Date.now(), content: String(content), attachmentIds: [],
    } }, extensions: {}, query: POST_FREE_TEXT_QUERY };
  }
  const sentAt = Date.now();
  window.postMessage({ __aigate_cmd: 'aigate-capture', action: 'refetch', url, method: 'POST', headers, body: bodyObj }, '*');
  // 只看「送出之後」的 graphql 回應：有 postFreeTextMessage.message 即成功；有 errors 即 Booking 拒絕（回報真因）
  for (let t = 0; t < 50; t++) {   // ~10s
    await new Promise(r => setTimeout(r, 200));
    for (let i = buffer.length - 1; i >= 0; i--) {
      const b = buffer[i];
      if (!b || (b.at || 0) < sentAt) continue;          // 只比對送出後的回應
      if (!/graphql\.json/i.test(b.url || '')) continue;
      const pm = b.body?.data?.chatMessage?.postFreeTextMessage?.message;
      if (pm && pm.messageId) return { ok: true, messageId: pm.messageId };
      const errs = b.body?.errors;
      if (Array.isArray(errs) && errs.length) {
        const em = errs.map(e => e && (e.message || e.code)).filter(Boolean).join('; ').slice(0, 220);
        return { ok: false, error: 'Booking 拒絕：' + (em || 'graphql error') };
      }
    }
  }
  return { ok: false, error: tpl ? '送出後未取得確認回應' : '送出後未取得確認回應（尚未學到送訊模板：請在 Booking 訊息頁手動送一則，連接器攔到後即可自動送）' };
}
// ───────── Agoda 客服出站：用攔到的 /chat/sendMessage 請求當模板，替換內容與目標對話後重放 ─────────
function findAgodaSendTemplate() {
  for (let i = reqBuffer.length - 1; i >= 0; i--) {
    const r = reqBuffer[i]; let b = r?.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) {} }
    if (r && /\/chat\/sendMessage/i.test(r.url || '') && b && typeof b === 'object' && 'message' in b) return { r, body: b };
  }
  return null;
}
function agodaFindConversation(bookingId) {
  for (let i = buffer.length - 1; i >= 0; i--) {
    if (!/\/chat\/searchConversations/i.test(buffer[i]?.url || '')) continue;
    const convs = buffer[i]?.body?.conversations;
    if (!Array.isArray(convs)) continue;
    const c = convs.find(x => x && String(x.bookingId) === String(bookingId));
    if (c) return c;
  }
  return null;
}
async function agodaCsSend(reservationId, content) {
  if (!reservationId || !content) return { ok: false, error: '缺對話 id 或內容' };
  const tpl = findAgodaSendTemplate();
  if (!tpl) return { ok: false, error: '尚未學到送訊模板：請在 Agoda 收件匣手動送一則，連接器攔到後即可自動送' };
  const conv = agodaFindConversation(reservationId);
  if (!conv) return { ok: false, error: '找不到該對話（請開著 Agoda 收件匣）' };
  const body = JSON.parse(JSON.stringify(tpl.body));
  body.message = String(content);
  if ('conversationId' in body) body.conversationId = conv.id;
  if ('bookingId' in body) body.bookingId = Number(conv.bookingId) || conv.bookingId;
  if ('memberId' in body) body.memberId = conv.memberId;
  if ('checkIn' in body) body.checkIn = conv.checkIn;
  if ('checkOut' in body) body.checkOut = conv.checkOut;
  if ('propertyId' in body) body.propertyId = conv.propertyId;
  if ('createConversationIfNotExist' in body) body.createConversationIfNotExist = false;
  // 收件人：該對話的客人 participant externalId（取不到就沿用模板原值）
  const guest = Array.isArray(conv.participants) ? conv.participants.find(p => String(p && p.type).toLowerCase() === 'guest') : null;
  if (guest && guest.externalId && 'target' in body) body.target = guest.externalId;
  const url = tpl.r.url;
  const headers = Object.assign({}, tpl.r.headers || {}, { 'content-type': (tpl.r.headers && (tpl.r.headers['content-type'] || tpl.r.headers['Content-type'])) || 'application/json' });
  const sentAt = Date.now();
  window.postMessage({ __aigate_cmd: 'aigate-capture', action: 'refetch', url, method: 'POST', headers, body }, '*');
  for (let t = 0; t < 50; t++) {   // ~10s
    await new Promise(r => setTimeout(r, 200));
    for (let i = buffer.length - 1; i >= 0; i--) {
      const b = buffer[i];
      if (!b || (b.at || 0) < sentAt || !/\/chat\/sendMessage/i.test(b.url || '')) continue;
      const bd = b.body || {};
      if (bd.error || bd.errors || bd.isFailed === true || bd.success === false) {
        return { ok: false, error: 'Agoda 拒絕：' + String((bd.error && (bd.error.message || bd.error)) || bd.message || 'sendMessage error').slice(0, 200) };
      }
      const mid = bd.id || bd.messageId || (bd.message && bd.message.id) || ('agoda-sent-' + sentAt);
      return { ok: true, messageId: String(mid) };
    }
  }
  return { ok: false, error: '送出後未取得確認回應' };
}
// ───────── Ctrip 客服出站：用攔到的 sendImMessageBody 請求當模板，替換內容與目標群組後重放 ─────────
function findTripSendTemplate() {
  for (let i = reqBuffer.length - 1; i >= 0; i--) {
    const r = reqBuffer[i]; let b = r?.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) {} }
    if (r && /\/sendImMessageBody/i.test(r.url || '') && b && typeof b === 'object' && b.message && typeof b.message === 'object') return { r, body: b };
  }
  return null;
}
function tripFindGroup(orderId) {
  for (let i = buffer.length - 1; i >= 0; i--) {
    if (!/\/getImGroupListV2/i.test(buffer[i]?.url || '')) continue;
    const groups = buffer[i]?.body?.groupList;
    if (!Array.isArray(groups)) continue;
    const g = groups.find(x => x && x.orderInfo && String(x.orderInfo.orderId) === String(orderId));
    if (g) return g;
  }
  return null;
}
// 該群組的 sessionId：取自已攔到的 queryMessageListV2 請求（真實值，不猜）
function tripSessionId(groupId) {
  for (let i = reqBuffer.length - 1; i >= 0; i--) {
    const r = reqBuffer[i]; if (!/\/queryMessageListV2/i.test(r?.url || '')) continue;
    let b = r?.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) {} }
    if (b && String(b.groupId) === String(groupId) && b.sessionId != null) return b.sessionId;
  }
  return null;
}
function tripUuid() {
  try { if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
  return 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); });
}
async function tripCsSend(reservationId, content) {
  if (!reservationId || !content) return { ok: false, error: '缺對話 id 或內容' };
  const tpl = findTripSendTemplate();
  if (!tpl) return { ok: false, error: '尚未學到送訊模板：請在 Ctrip 客服手動送一則，連接器攔到後即可自動送' };
  const g = tripFindGroup(reservationId);
  if (!g || !g.groupId) return { ok: false, error: '找不到該對話群組（請開著 Ctrip 客服訊息頁）' };
  const body = JSON.parse(JSON.stringify(tpl.body));
  body.groupId = String(g.groupId);
  if (g.bizType != null) body.bizType = String(g.bizType);
  const sid = tripSessionId(g.groupId) ?? g.sessionId ?? tpl.body.sessionId;
  if (sid != null) body.sessionId = sid;
  // 沿用模板 message 骨架（type/renderType/ext），只換文字與訊息 key
  body.message = Object.assign({}, tpl.body.message);
  body.message.text = String(content);
  body.message.messageText = String(content);
  body.message.messageDesc = String(content);
  body.message.messageKey = tripUuid();
  const url = tpl.r.url;
  const headers = Object.assign({}, tpl.r.headers || {}, { 'content-type': (tpl.r.headers && (tpl.r.headers['content-type'] || tpl.r.headers['Content-type'])) || 'application/json' });
  const sentAt = Date.now();
  window.postMessage({ __aigate_cmd: 'aigate-capture', action: 'refetch', url, method: 'POST', headers, body }, '*');
  for (let t = 0; t < 50; t++) {   // ~10s
    await new Promise(r => setTimeout(r, 200));
    for (let i = buffer.length - 1; i >= 0; i--) {
      const b = buffer[i];
      if (!b || (b.at || 0) < sentAt || !/\/sendImMessageBody/i.test(b.url || '')) continue;
      const bd = b.body || {};
      const rcode = bd.resStatus && bd.resStatus.rcode;
      if (bd.data && bd.data.msgId && (rcode === 0 || rcode == null)) return { ok: true, messageId: String(bd.data.msgId) };
      if (rcode != null && rcode !== 0) return { ok: false, error: 'Ctrip 拒絕：' + String((bd.resStatus && bd.resStatus.rmsg) || ('rcode ' + rcode)).slice(0, 200) };
      const ack = bd.ResponseStatus && bd.ResponseStatus.Ack;
      if (ack && String(ack).toLowerCase() !== 'success') return { ok: false, error: 'Ctrip 拒絕：' + String(ack).slice(0, 200) };
    }
  }
  return { ok: false, error: '送出後未取得確認回應' };
}
// 客服出站：實際 GET/POST 由背景 service worker 進行（MV3 內容腳本 fetch 受頁面 CORS 限制，
// 打 AI-GATE 會被擋）。本頁只負責收到背景的 cs_send 後，用攔到的 postFreeTextMessage 模板重放送出。
function pushNew(force) {
  if (!alive()) return 0;
  if (!force && !OTA_ENABLED) return 0;   // 自動推送：關閉抓單時停止（手動 force 仍可）
  try {
    const all = extractAll();
    reportOrderPage();
    chrome.storage.local.set({ [`parsed_${PLATFORM}`]: all.length, [`parsedAt_${PLATFORM}`]: Date.now() }).catch(() => {});
    if (force) sentKeys = new Set();
    const fresh = all.filter(r => !sentKeys.has(r.confirmation_id + '|' + r.status));
    if (!fresh.length) return 0;
    fresh.forEach(r => sentKeys.add(r.confirmation_id + '|' + r.status));
    chrome.runtime.sendMessage({ type: 'reservations', platform: PLATFORM, reservations: fresh }).catch(() => {});
    return fresh.length;
  } catch (e) { return 0; } // context invalidated 等情況直接吞掉，不往外拋
}

// ───────── 自動翻頁（只點「下一頁」，不碰其他控制項）─────────
function isDisabledEl(el) {
  if (!el) return true;
  try {
    if (el.getAttribute && (el.getAttribute('disabled') != null || el.getAttribute('aria-disabled') === 'true')) return true;
    const c = (el.className && el.className.toString) ? el.className.toString() : '';
    if (/disabled/i.test(c)) return true;
    if (el.classList && el.classList.contains('disabled')) return true;
  } catch (e) {}
  return false;
}
// 找出「下一頁」控制項：rel=next、aria-label 含 next/下一、文字剛好是下一頁/Next/›/» 等，或常見分頁套件 class
function findNextPageControl() {
  try {
    const rel = document.querySelector('a[rel="next"]');
    if (rel && !isDisabledEl(rel)) return rel;
    const reText = /^(下一頁|下一页|next|next\s*page|›|»|▶|＞|>)$/i;
    const els = document.querySelectorAll('a,button,[role="button"],li.ant-pagination-next,.ant-pagination-next,.next,.pagination-next');
    for (const el of els) {
      if (isDisabledEl(el)) continue;
      const al = (el.getAttribute && el.getAttribute('aria-label') || '').trim();
      if (/next|下一[頁页]/i.test(al)) return el;
      const tx = (el.textContent || '').trim();
      if (tx.length <= 8 && reText.test(tx)) return el;
      if (el.classList && (el.classList.contains('ant-pagination-next') || el.classList.contains('pagination-next'))) return el;
    }
  } catch (e) {}
  return null;
}
// 已知各平台的「訂單列表 API」特徵（用來做精準下一頁重打）
// pagePath：頁碼欄位在請求 body 裡的巢狀路徑（沒給就在最上層通用偵測）；pageSize：固定每頁筆數
// （沒給就用回應的訂單陣列長度）；totalKey：回應裡的總筆數欄位。
const LIST_API = {
  trip_com: {
    match: /queryOrderList/i,
    listKeys: ['orderList', 'list', 'items', 'data'],
    totalKey: 'total',
    pagePath: ['orderQueryCondition', 'pageInfo', 'pageIndex'], // 0 起算
    pageSize: 10,
  },
  // Booking：GET，分頁在網址 ?page=，每頁 100，沒有 total → 用 data.hasNextPage 判斷還有沒有下一頁
  booking_com: {
    match: /retrieve_list_v2/i,
    queryMode: true,
    queryPage: 'page',                 // 網址上的頁碼參數（1 起算）
    hasNextKey: ['data', 'hasNextPage'],
    listPath: ['data', 'reservations'], // 該頁訂單陣列（用來判斷是否空頁）
  },
  // Agoda：POST list，body 的 pageIndex(1 起算)＋pageSize；總數在 pagedBookingList.totalCount
  agoda: {
    match: /\/Booking\/list\//i,
    listKeys: ['items', 'bookings'],
    pagePath: ['pageIndex'],
    totalPath: ['pagedBookingList', 'totalCount'],
  },
};
function getPath(obj, path) { let o = obj; for (const k of path) { if (!o || typeof o !== 'object') return undefined; o = o[k]; } return o; }
function setPath(obj, path, val) { let o = obj; for (let i = 0; i < path.length - 1; i++) { if (!o[path[i]] || typeof o[path[i]] !== 'object') o[path[i]] = {}; o = o[path[i]]; } o[path[path.length - 1]] = val; }
function getQ(url, k) { const m = url.match(new RegExp('[?&]' + k + '=([^&]*)')); return m ? decodeURIComponent(m[1]) : null; }
function setQ(url, k, v) { const re = new RegExp('([?&])' + k + '=[^&]*'); return re.test(url) ? url.replace(re, '$1' + k + '=' + v) : url + (url.includes('?') ? '&' : '?') + k + '=' + v; }
function stripQ(url, k) { return url.replace(new RegExp('([?&])' + k + '=[^&]*'), '$1').replace(/[?&]$/, ''); }

// 網址 query 分頁（GET）：取最近一筆符合的回應網址，一頁一頁重打；每翻一頁都等「那一頁自己」的回應
// 回來、讀它的 hasNextPage 才決定要不要再翻，避免衝太快翻一堆空頁。
async function fetchAllPagesViaQuery(spec, maxPages) {
  const listLen = (body) => { const a = spec.listPath ? getPath(body, spec.listPath) : null; return Array.isArray(a) ? a.length : null; };
  // 基準頁：挑「最近一筆有資料(count>0)」的回應，避免挑到空頁（Booking 剛好滿頁時會多出一頁空的）
  let baseResp = null, fallback = null;
  for (let i = buffer.length - 1; i >= 0; i--) {
    const b = buffer[i];
    if (!b || !spec.match.test(b.url || '')) continue;
    if (!fallback) fallback = b;
    const n = listLen(b.body);
    if (n == null || n > 0) { baseResp = b; break; }
  }
  baseResp = baseResp || fallback;
  if (!baseResp) return 0;
  const baseKey = stripQ(baseResp.url, spec.queryPage);
  // 找 buffer 裡「同查詢＋指定頁碼」的回應（最新一筆）
  const respForPage = (p) => {
    for (let i = buffer.length - 1; i >= 0; i--) {
      const b = buffer[i];
      if (b && spec.match.test(b.url || '') && stripQ(b.url, spec.queryPage) === baseKey && (getQ(b.url, spec.queryPage) || '1') === String(p)) return b;
    }
    return null;
  };
  // 這一頁是否還有下一頁：hasNextPage===true 且這頁不是空頁才算（空頁/undefined 一律停）
  const pageHasNext = (p) => { const r = respForPage(p); if (!r) return false; const n = listLen(r.body); if (n === 0) return false; return getPath(r.body, spec.hasNextKey) === true; };
  // 等「指定頁」的回應落地（最多 ~5 秒）
  const waitForPage = async (p) => { for (let t = 0; t < 25; t++) { if (!alive()) return false; if (respForPage(p)) return true; await new Promise(r => setTimeout(r, 200)); } return false; };

  let page = parseInt(getQ(baseResp.url, spec.queryPage) || '1', 10) || 1;
  let done = 0;
  for (let k = 0; k < maxPages; k++) {
    if (!alive()) break;
    if (!pageHasNext(page)) break;               // 目前這一頁沒有下一頁就停
    page += 1;
    const url = setQ(baseResp.url, spec.queryPage, String(page));
    window.postMessage({ __aigate_cmd: 'aigate-capture', action: 'refetch', url, method: 'GET' }, '*');
    done += 1;
    await waitForPage(page);                       // 等這一頁回來再判斷下一輪
  }
  if (done) await new Promise(r => setTimeout(r, 1000));
  return done;
}

// 精準翻頁：找出攔到的列表請求，依回應的 total 算總頁數，用下一頁參數重打（回應自動被攔截）。
// 回傳重打了幾頁；回傳 0 代表無法用此法（交給 clickThroughPages 退回自動點頁）。
async function fetchAllPagesViaApi(maxPages = 50) {
  const spec = LIST_API[PLATFORM];
  if (!spec) return 0;
  if (spec.queryMode) return fetchAllPagesViaQuery(spec, maxPages);
  // 最近一筆符合的請求
  let req = null;
  for (let i = reqBuffer.length - 1; i >= 0; i--) { if (spec.match.test(reqBuffer[i].url)) { req = reqBuffer[i]; break; } }
  if (!req || !req.body || typeof req.body !== 'object') return 0;
  const body = req.body;

  // 取得頁碼欄位：優先用設定的巢狀路徑，否則在最上層通用偵測
  let pagePath = null, firstIdx = null;
  if (Array.isArray(spec.pagePath) && Number.isInteger(getPath(body, spec.pagePath))) {
    pagePath = spec.pagePath; firstIdx = getPath(body, spec.pagePath);
  } else {
    const pk = Object.keys(body).find(k => /^page(index|no|num|number)?$/i.test(k) && Number.isInteger(body[k]));
    if (pk) { pagePath = [pk]; firstIdx = body[pk]; }
  }
  if (pagePath == null) return 0;

  // 總筆數與每頁筆數（size：設定值 → 上層 size 欄位 → 回應訂單陣列長度）
  const sizeKey = Object.keys(body).find(k => /pagesize|pagecount|^size$|^rows$|^limit$/i.test(k) && Number.isInteger(body[k]));
  let total = null, size = spec.pageSize || (sizeKey ? body[sizeKey] : null);
  const totalKey = spec.totalKey || 'total';
  for (let i = buffer.length - 1; i >= 0; i--) {
    const b = buffer[i];
    if (!b || !spec.match.test(b.url) || !b.body || typeof b.body !== 'object') continue;
    const t = spec.totalPath ? getPath(b.body, spec.totalPath) : b.body[totalKey];
    if (typeof t !== 'number' || t <= 0) continue;   // 掃到真的有總數的回應才用（跳過空/0 的）
    total = t;
    if (!size) { for (const lk of (spec.listKeys || [])) { const arr = getPath(b.body, spec.totalPath ? spec.totalPath.slice(0, -1).concat(lk) : [lk]); if (Array.isArray(arr)) { size = arr.length; break; } } }
    break;
  }
  if (!total || !size) return 0;
  const pages = Math.ceil(total / size);
  let done = 0;
  for (let k = 1; k < pages && k <= maxPages; k++) {
    if (!alive()) break;
    const nb = JSON.parse(JSON.stringify(body));
    setPath(nb, pagePath, firstIdx + k);
    window.postMessage({ __aigate_cmd: 'aigate-capture', action: 'refetch', url: req.url, method: req.method || 'POST', headers: req.headers || null, body: nb }, '*');
    done++;
    await new Promise(r => setTimeout(r, 1600)); // 等該頁回應落地
  }
  if (done) await new Promise(r => setTimeout(r, 1200));
  return done;
}

// 連續點下一頁，直到沒有下一頁、或點了也沒有新訂單、或達上限。回傳翻了幾頁。
async function clickThroughPages(maxPages = 25) {
  let pages = 0;
  for (let i = 0; i < maxPages; i++) {
    if (!alive()) break;
    const before = extractAll().length;
    const btn = findNextPageControl();
    if (!btn) break;
    try { btn.click(); } catch (e) { break; }
    pages++;
    await new Promise(r => setTimeout(r, 2600)); // 等該頁的訂單 API 回應進 buffer
    if (extractAll().length <= before) break;    // 沒有更多新訂單就停
  }
  return pages;
}
function sendReconcile() {
  try {
    const all = extractAll();
    const ids = all.map(r => r.confirmation_id).filter(Boolean);
    const dates = all.map(r => r.check_in).filter(Boolean).sort();
    if (ids.length && alive()) {
      chrome.runtime.sendMessage({
        type: 'reconcile', platform: PLATFORM,
        confirmation_ids: ids, coverage_from: dates[0], coverage_to: dates[dates.length - 1],
      }).catch(() => {});
    }
  } catch (e) {}
}

// ───────── Trip：自動按「顯示訂單」讓列表載入（免每次 refresh 後手動點）─────────
function haveOrdersLoaded() {
  return reqBuffer.some(r => /queryOrderList/i.test(r.url)) || buffer.some(b => /queryOrderList/i.test(b.url));
}
function findShowOrdersBtn() {
  // 只認明確的「顯示/查詢訂單」字樣，避免誤點改動篩選的其他按鈕
  const re = /顯示訂單|显示订单|查詢訂單|查询订单|顯示訂單列表|show\s*order|load\s*order/i;
  const els = document.querySelectorAll('button,[role="button"],a,.btn,[class*="btn"]');
  for (const el of els) {
    if (isDisabledEl(el)) continue;
    const tx = (el.textContent || '').trim();
    if (tx.length <= 12 && re.test(tx)) return el;
  }
  return null;
}
// 載入後最多嘗試 N 次：若訂單還沒載入就按「顯示訂單」，直到訂單 API 出現。
async function autoLoadOrders(tries = 12) {
  if (PLATFORM !== 'trip_com') return false;
  for (let i = 0; i < tries; i++) {
    if (!alive()) return false;
    if (haveOrdersLoaded()) return true;
    const btn = findShowOrdersBtn();
    if (btn) { try { btn.click(); } catch (e) {} }
    await new Promise(r => setTimeout(r, 1500));
  }
  return haveOrdersLoaded();
}
// 頁面載入後自動跑一次（SPA 需等按鈕渲染出來）；關閉抓單時不自動載入
setTimeout(() => { if (OTA_ENABLED) autoLoadOrders().catch(() => {}); }, 3000);

// ───────── 與 popup 溝通：手動擷取 / 翻頁擷取 / 匯出樣本 / 保活 ─────────
chrome.runtime.onMessage.addListener((msg, _s, send) => {
  if (msg?.type === 'capture_all_pages') {
    (async () => {
      let pages = 0, method = 'api';
      if (!haveOrdersLoaded()) { try { await autoLoadOrders(); } catch (e) {} }
      try { pages = await fetchAllPagesViaApi(); } catch (e) {}
      if (!pages) { method = 'click'; try { pages = await clickThroughPages(); } catch (e) {} }
      const n = pushNew(true);
      sendReconcile();
      send?.({ ok: true, platform: PLATFORM, parsed: extractAll().length, pushed: n, pages, method });
    })();
    return true;
  }
  if (msg?.type === 'cs_ping') { send?.({ ok: true, platform: PLATFORM, loggedOut: looksLoggedOut() }); return true; }
  if (msg?.type === 'cs_send') {
    (async () => { try { send?.(await csSend(msg.productId, msg.content)); } catch (e) { send?.({ ok: false, error: String(e) }); } })();
    return true;
  }
  if (msg?.type === 'capture_push') {
    (async () => {
      if (PLATFORM === 'trip_com' && !haveOrdersLoaded()) { try { await autoLoadOrders(); } catch (e) {} }
      const n = pushNew(true);
      // 對帳：手動擷取時，把這次在後台看到的所有有效訂單號＋涵蓋日期範圍一起送出，讓系統找出
      // 「系統有、但平台這次列表已看不到」的訂單標疑似取消（Agoda 等取消後只是從列表消失）。
      sendReconcile();
      send?.({ ok: true, platform: PLATFORM, parsed: extractAll().length, pushed: n });
    })();
    return true;
  }
  if (msg?.type === 'capture_export') {
    // 優先保留「像訂單」的回應（含訂單陣列/訂單欄位），再補最近的其他回應，確保匯出含訂單 API。
    const scored = buffer.map(b => { const out = []; try { walk(b.body, out); } catch (e) {} return { b, hit: out.length }; });
    const reservationy = scored.filter(s => s.hit > 0).map(s => s.b);
    const recent = buffer.slice(-40);
    const seen = new Set(); const sample = [];
    for (const b of [...reservationy, ...recent]) { if (seen.has(b)) continue; seen.add(b); sample.push({ url: b.url, body: b.body }); }
    // 另附攔到的「請求參數」（含分頁欄位），供開發者設定精準翻頁
    const requests = reqBuffer.slice(-40).map(r => ({ url: r.url, method: r.method, body: r.body }));
    send?.({ ok: true, platform: PLATFORM, parsed: extractAll().length, sample: sample.slice(0, 80), requests });
  } else if (msg?.type === 'keep_alive') {
    if (!OTA_ENABLED) { send?.({ ok: true, skipped: true }); return true; }  // 關閉抓單時不保活刷新
    loadRules();
    if (!looksLoggedOut()) location.reload();
    send?.({ ok: true });
  }
  return true;
});

function looksLoggedOut() {
  if (/\/sign-?in|\/login|auth/i.test(location.href)) return true;
  if (document.querySelector('input[type="password"]')) return true;
  return false;
}
const loggedOutTimer = setInterval(() => {
  if (!alive()) { clearInterval(loggedOutTimer); return; }
  if (PLATFORM && looksLoggedOut()) chrome.runtime.sendMessage({ type: 'logged_out', platform: PLATFORM }).catch(() => {});
}, 30_000);
