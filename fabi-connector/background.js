// AI-GATE FABI 連接器（瀏覽器擴充套件）
// 不登入、不存帳密：沿用你在這個瀏覽器自己登入 FABI 的狀態。
// 1. 監看 FABI 網頁自己發出的請求，取得目前的 access_token、company_uid、brand_uid。
// 2. 每天越南時間 23:20（漏跑則開機或每小時補跑）向 AI-GATE 問要抓哪些日期，
//    逐日抓「門市營收（A02 sale-summary/stores）」與各門市「品項（B04 sale-summary/items）」，送進 AI-GATE。

const API = 'https://posapi.ipos.vn'
const FABI_PAGE = 'https://fabi.ipos.vn/report/revenue/revenue-by-stores'
const VN_OFFSET_MS = 7 * 3600_000
const RUN_HOUR_VN = 23, RUN_MIN_VN = 20

// ── 取得 FABI 網頁自己的登入狀態 ─────────────────────────────
// 只採用「FABI 回應成功」的請求所帶的登入碼，避免存到過期或錯誤的登入碼
const pending = new Map()
chrome.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    const u = new URL(d.url)
    if (/\/auth\//.test(u.pathname)) return
    if (d.method !== 'GET') return
    const hs = d.requestHeaders || []
    const h = hs.find(x => x.name.toLowerCase() === 'access_token')
    if (!h?.value) return
    // FABI 網頁自己帶的登入相關標頭（含 Authorization），原樣沿用
    const hdrs = {}
    for (const x of hs) {
      const n = x.name.toLowerCase()
      if (x.value && (n === 'authorization' || n === 'access_token' || n === 'fabi_type' || n === 'accept-language' || (n.startsWith('x-') && n !== 'x-client-timezone'))) hdrs[n] = x.value
    }
    const brand = u.searchParams.get('brand_uid') || u.searchParams.get('list_brand_uid')
    pending.set(d.requestId, {
      token: h.value,
      hdrs,
      company_uid: u.searchParams.get('company_uid'),
      brand_uid: brand && /^[0-9a-f-]{36}$/i.test(brand) ? brand : null,
    })
    if (pending.size > 200) pending.delete(pending.keys().next().value)
  },
  { urls: [`${API}/*`] },
  ['requestHeaders', 'extraHeaders'],
)
chrome.webRequest.onCompleted.addListener(
  (d) => {
    const p = pending.get(d.requestId)
    pending.delete(d.requestId)
    chrome.storage.local.get('fabiSeen').then(({ fabiSeen }) => {
      const f = fabiSeen || { n: 0, ok: 0, last: '' }
      chrome.storage.local.set({ fabiSeen: { n: f.n + 1, ok: f.ok + (d.statusCode >= 200 && d.statusCode < 300 ? 1 : 0), last: `${d.statusCode} ${new URL(d.url).pathname.split('/').slice(-2).join('/')}${p ? '' : '（無登入標頭）'}` } })
    })
    if (!p || d.statusCode < 200 || d.statusCode >= 300) return
    const patch = { token: p.token, hdrs: p.hdrs, tokenAt: Date.now() }
    if (p.company_uid) patch.company_uid = p.company_uid
    if (p.brand_uid) patch.brand_uid = p.brand_uid
    chrome.storage.local.set(patch)
  },
  { urls: [`${API}/*`] },
)
chrome.webRequest.onErrorOccurred.addListener((d) => { pending.delete(d.requestId) }, { urls: [`${API}/*`] })

// FABI 請求紀錄（匯出樣本用）：只記路徑與查詢參數（去掉權杖類參數），不記標頭
const fabiWebLog = []
const FABI_SECRET_PARAM = /token|secret|password|signature|session/i
function fabiLog(u, method) {
  const params = {}
  for (const [k, v] of u.searchParams) if (!FABI_SECRET_PARAM.test(k)) params[k] = v
  fabiWebLog.push({ at: new Date().toISOString(), method, host: u.host, path: u.pathname, params })
  while (fabiWebLog.length > 100) fabiWebLog.shift()
  chrome.storage.session.set({ fabiWebLog }).catch(() => {})
}

// FABI 網頁送往任何 *.ipos.vn API 的請求都記下（報表可能不在 posapi 主機）
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.type !== 'xmlhttprequest' || !/^https:\/\/fabi\.ipos\.vn/.test(d.initiator || '')) return
    const u = new URL(d.url)
    if (/\/auth\//.test(u.pathname) || /^(ivt|apiivt)\./.test(u.host) || d.method === 'OPTIONS') return
    fabiLog(u, d.method)
  },
  { urls: ['https://*.ipos.vn/*'] },
)

// FABI 樣本查詢：在使用者開著的 FABI 分頁裡，把最近看到的報表請求（排除已串接的門市營收、品項）各重送一次，回應遮罩後放進樣本
const FABI_KNOWN = ['/api/v3/reports/sale-summary/stores', '/api/v3/reports/sale-summary/items']
async function fabiProbe() {
  const [tab] = await chrome.tabs.query({ url: 'https://fabi.ipos.vn/*' })
  if (!tab) return { ok: false, error: '沒有開著的 FABI 分頁：請開 fabi.ipos.vn 要串接的報表頁並查詢一次' }
  const auth = { ...(await chrome.storage.local.get(['token', 'hdrs', 'tokenAt'])), tabId: tab.id }
  if (!auth.token) return { ok: false, error: '還沒取得 FABI 登入狀態：請在 FABI 報表頁查詢一次' }
  const { fabiWebLog: saved } = await chrome.storage.session.get('fabiWebLog')
  const log = fabiWebLog.length ? fabiWebLog : (saved || [])
  const seen = new Map()
  // 報表類（路徑含 report／summary／payment）優先，最多 8 個
  const score = (p) => (/report|summary|payment|sale/i.test(p) ? 0 : 1)
  for (const x of log.slice().reverse()) {
    const k = `${x.host || ''}${x.path}`
    if (x.method === 'GET' && !FABI_KNOWN.includes(x.path) && !seen.has(k)) seen.set(k, x)
  }
  const results = []
  for (const x of [...seen.values()].sort((a, b) => score(a.path) - score(b.path)).slice(0, 8)) {
    const target = x.host && x.host !== 'posapi.ipos.vn' ? `https://${x.host}${x.path}` : x.path
    try { results.push({ key: `${x.host || ''}${x.path}`, status: 200, params: x.params, response: tpbClean(await fabiGet(auth, target, x.params, 0)) }) } catch (e) { results.push({ key: `${x.host || ''}${x.path}`, params: x.params, error: String(e?.message || e).slice(0, 200) }) }
  }
  if (!results.length) return { ok: false, error: '還沒看到新的 FABI 報表請求：請在 FABI 打開要串接的報表頁並查詢一次' }
  return { ok: true, results }
}

// ── 排程 ───────────────────────────────────────────────────
function nextRunAt() {
  const now = Date.now()
  const vn = new Date(now + VN_OFFSET_MS)
  let t = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate(), RUN_HOUR_VN, RUN_MIN_VN) - VN_OFFSET_MS
  if (t <= now) t += 86400_000
  return t
}
function schedule() {
  chrome.alarms.create('daily', { when: nextRunAt(), periodInMinutes: 1440 })
  chrome.alarms.create('catchup', { periodInMinutes: 60 })
}
chrome.runtime.onInstalled.addListener(schedule)
chrome.runtime.onStartup.addListener(() => { schedule(); maybeCatchUp() })
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'daily') run('排程')
  if (a.name === 'catchup') { maybeCatchUp(); maybeTpbAutoSync() }
})

const vnDate = (ms = Date.now()) => new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10)

// 開機或每小時檢查：上次成功不是今天（越南時間）就補跑一次，伺服器會決定缺哪些日期
async function maybeCatchUp() {
  const s = await chrome.storage.local.get(['lastSuccessDay', 'ivtLastSuccessDay', 'ivtSeen'])
  if (s.lastSuccessDay !== vnDate() || (s.ivtSeen && s.ivtLastSuccessDay !== vnDate())) await run('補跑')
  const { backfill } = await chrome.storage.local.get('backfill')
  if (backfill?.dates?.length) runBackfill('補抓續跑')
}

// ── 主流程 ─────────────────────────────────────────────────
// TPBank Biz 診斷：記下 biz.tpb.vn/gateway 的請求網址、方法、來源類型與送出內容（不含標頭、不含回應），供「匯出樣本」判斷
// TPBank Biz 唯讀查詢：交易明細、彙總、繳費紀錄、分類清單（只查詢，不發起任何交易）
const TPB_BASE = 'https://biz.tpb.vn/gateway/api'
const TPB_QUERIES = {
  history: { suffix: '/casa-core-service/client-api/v1/account/casa/history/paging', method: 'POST' },
  summary: { suffix: '/casa-core-service/client-api/v1/account/casa/history/summary', method: 'POST' },
  bills: { suffix: '/common-core-service/client-api/v1/customer-trans/searchs', method: 'POST', qs: '?response=queryList&succeed=true' },
  categories: { suffix: '/casa-core-service/client-api/v1/category/list', method: 'GET' },
}
const TPB_SKIP_HEADER = /^(cookie|host|origin|referer|user-agent|accept-encoding|content-length|connection|sec-|priority$)/i
// 記下網銀自己送出請求時帶的標頭（登入用），只存在瀏覽器記憶體，不寫進樣本
chrome.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    if (d.tabId <= 0 || d.type !== 'xmlhttprequest') return
    const h = {}
    for (const x of d.requestHeaders || []) if (x.value && !TPB_SKIP_HEADER.test(x.name)) h[x.name] = x.value
    if (Object.keys(h).length) chrome.storage.session.set({ tpbHdrs: { headers: h, tabId: d.tabId, at: Date.now() } }).then(() => maybeTpbAutoSync()).catch(() => {})
  },
  { urls: ['https://biz.tpb.vn/gateway/*'] },
  ['requestHeaders', 'extraHeaders'],
)

const tpbWebLog = []
// 遮罩長數字（帳號）與長字串（登入權杖、QR 雜湊）；登入相關請求的內容一律不記錄
const tpbMask = (t) => String(t).replace(/eyJ[A-Za-z0-9_\-]*(\.[A-Za-z0-9_\-]+)+/g, '[token]').replace(/[A-Za-z0-9_\-]{40,}/g, '[token]').replace(/\d{10,}/g, (m) => m.slice(0, 2) + '***' + m.slice(-2))
const TPB_NO_BODY = /\/(auth|otp|smartotp|login|logout|password|token)/i
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    let body = ''
    try {
      const raw = d.requestBody?.raw?.[0]?.bytes
      if (raw) body = new TextDecoder().decode(raw).slice(0, 3000)
      else if (d.requestBody?.formData) body = JSON.stringify(d.requestBody.formData).slice(0, 3000)
    } catch (e) {}
    const path = d.url.replace('https://biz.tpb.vn', '').split('?')[0]
    const key = Object.keys(TPB_QUERIES).find(k => path.endsWith(TPB_QUERIES[k].suffix))
    if (key && body && d.tabId > 0) {
      // 網銀自己送出的查詢內容（未遮罩）只存在瀏覽器記憶體（storage.session，關閉瀏覽器即清除），供唯讀查詢沿用
      chrome.storage.session.get('tpbTpl').then(({ tpbTpl }) => chrome.storage.session.set({ tpbTpl: { ...(tpbTpl || {}), [key]: { body, tabId: d.tabId, at: Date.now() } } })).catch(() => {})
    }
    tpbWebLog.push({ at: new Date().toISOString(), method: d.method, url: tpbMask(d.url.replace('https://biz.tpb.vn', '')), type: d.type, tabId: d.tabId, frameId: d.frameId, initiator: d.initiator || '', body: TPB_NO_BODY.test(path) ? (body ? '[略過登入內容]' : '') : tpbMask(body) })
    while (tpbWebLog.length > 150) tpbWebLog.shift()
    chrome.storage.session.set({ tpbWebLog }).catch(() => {}) // 背景程式被瀏覽器停掉後仍保留
  },
  { urls: ['https://biz.tpb.vn/gateway/*'] },
  ['requestBody'],
)

let running = false
// MV3 背景程式閒置約 30 秒沒有任何擴充功能 API 呼叫或事件就會被瀏覽器停掉；
// 等待一個慢的報表請求時會被誤判閒置而中斷，所以執行期間每 20 秒呼叫一次 API 保持運作
let keepAliveTimer = null, keepAliveUsers = 0
function keepAlive(on) {
  keepAliveUsers = Math.max(0, keepAliveUsers + (on ? 1 : -1))
  if (keepAliveUsers > 0 && !keepAliveTimer) keepAliveTimer = setInterval(() => { chrome.runtime.getPlatformInfo(() => {}) }, 20_000)
  if (keepAliveUsers === 0 && keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null }
}
chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg?.type === 'run') { run('手動').then(r => reply(r)); return true }
  if (msg?.type === 'fabi_probe') { fabiProbe().then(r => reply(r)).catch(e => reply({ ok: false, error: String(e?.message || e) })); return true }
  if (msg?.type === 'fabi_weblog') {
    chrome.storage.session.get('fabiWebLog').then(({ fabiWebLog: saved }) => reply({ ok: true, items: fabiWebLog.length ? fabiWebLog.slice() : (saved || []) })).catch(() => reply({ ok: true, items: fabiWebLog.slice() }))
    return true
  }
  if (msg?.type === 'tpb_probe') { tpbProbe().then(r => reply(r)).catch(e => reply({ ok: false, error: String(e?.message || e) })); return true }
  if (msg?.type === 'tpb_weblog') {
    chrome.storage.session.get('tpbWebLog').then(({ tpbWebLog: saved }) => reply({ ok: true, items: tpbWebLog.length ? tpbWebLog.slice() : (saved || []) })).catch(() => reply({ ok: true, items: tpbWebLog.slice() }))
    return true
  }
  if (msg?.type === 'tpb_sync') { tpbSync('手動').then(r => reply({ ok: true, message: r || 'TPBank：沒有開著的網銀分頁，請先在這個瀏覽器登入 biz.tpb.vn' })).catch(e => reply({ ok: false, message: String(e?.message || e) })); return true }
  if (msg?.type === 'backfill') { startBackfill(msg).then(r => reply(r)); return true }
})

async function setStatus(text, ok) {
  await chrome.storage.local.set({ lastStatus: text, lastStatusAt: Date.now(), lastOk: !!ok })
}
function notify(title, message) {
  chrome.notifications.create({ type: 'basic', iconUrl: 'icon128.png', title, message })
}

async function run(trigger) {
  if (running) return { ok: false, message: '正在執行中' }
  running = true
  keepAlive(true)
  const parts = [], errors = []
  try {
    const cfg = await chrome.storage.local.get(['appUrl', 'key'])
    if (!cfg.appUrl || !cfg.key) throw new Error('尚未設定系統網址與連接器金鑰（點擴充套件圖示設定）')
    const app = cfg.appUrl.replace(/\/+$/, '')
    // FABI 與 IVT 各自執行，一邊失敗不影響另一邊
    try { parts.push(await runFabi(trigger, app, cfg.key)) } catch (e) { errors.push(`FABI：${e?.message || e}`); await reportLoginFailure(app, cfg.key, 'fabi_login', e) }
    try { const r = await runIvt(trigger, app, cfg.key); if (r) parts.push(r) } catch (e) { errors.push(`IVT：${e?.message || e}`); await reportLoginFailure(app, cfg.key, 'ivt_login', e) }
    // TPBank：網銀開著才同步，失敗不影響 FABI／IVT 結果（網銀登入時間短，過期屬正常）
    const { tpbHdrs: th } = await chrome.storage.session.get('tpbHdrs')
    if (th?.headers && Date.now() - th.at <= TPB_HDR_FRESH_MS) {
      try { const r = await tpbSync(trigger); if (r) parts.push(r) } catch (e) { parts.push(`TPBank：略過（${e?.message || e}）`) }
    } else if (th?.headers) parts.push('TPBank：網銀已閒置超過 40 分鐘（登入可能已過期），下次打開網銀時會自動同步')
    if (errors.length) throw new Error([...parts, ...errors].join('\n'))
    const msg = `${trigger}完成：\n${parts.join('\n')}`
    await setStatus(msg, true)
    return { ok: true, message: msg }
  } catch (e) {
    const msg = `${trigger}失敗：${e?.message || e}`
    await setStatus(msg, false)
    notify('FABI 連接器', msg)
    return { ok: false, message: msg }
  } finally {
    running = false
    keepAlive(false)
    // 有排隊中的補抓就接著做
    chrome.storage.local.get('backfill').then(({ backfill }) => { if (backfill?.dates?.length) runBackfill('補抓') })
  }
}

async function runFabi(trigger, app, key, only) {
  const dates = only || (await appFetch(app, key, '/api/connector/pos/plan')).dates || []
  if (!dates.length) { await chrome.storage.local.set({ lastSuccessDay: vnDate() }); return 'FABI：沒有需要抓的日期' }

  await setStatus(`${trigger}執行中（FABI）：共 ${dates.length} 天（${dates[0]}～${dates[dates.length - 1]}），請勿關閉 FABI 分頁`, true)
  const auth = await ensureFabiAuth()
  const done = []
  try {
    for (const date of dates) {
      const r = await fetchDay(auth, date)
      const res = await appFetch(app, key, '/api/connector/pos/ingest', { method: 'POST', body: JSON.stringify(r) })
      done.push(`${date}：${res.stores} 店 / Net ${Math.round(res.net).toLocaleString('vi-VN')}${r.payments ? ` / 付款方式 ${res.payments ?? 0} 筆${r.payments.check?.perStoreKept ? '' : '（逐店加總不符，只存全品牌）'}` : ` / 付款方式未取得（${r.payError || '原因不明'}）`}${res.unmapped?.length ? `（${res.unmapped.length} 店未對應）` : ''}`)
      await setStatus(`${trigger}執行中（FABI）：已完成 ${done.length}/${dates.length} 天（最新 ${date}），請勿關閉 FABI 分頁`, true)
    }
  } finally {
    if (auth.createdTab) chrome.tabs.remove(auth.tabId).catch(() => {})
  }
  if (!only) await chrome.storage.local.set({ lastSuccessDay: vnDate() })
  return `FABI\n${done.join('\n')}`
}

// ── 登入失敗通知：只在「未登入／登入過期」類錯誤時回報主 app，由主 app 透過 LINE 手機中繼通知（主 app 端 6 小時節流）
const LOGIN_FAIL_RE = /未登入|登入已過期|重新登入|等不到 (FABI|IVT) 登入狀態|拒絕存取/
async function reportLoginFailure(app, key, kind, err) {
  const message = String(err?.message || err || '')
  if (!LOGIN_FAIL_RE.test(message)) return
  try {
    await fetch(`${app}/api/connector/pos/alert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'x-connector-version': chrome.runtime.getManifest().version },
      body: JSON.stringify({ kind, message: message.slice(0, 300) }),
    })
  } catch { /* 通知失敗不影響主流程 */ }
}

// ── 補抓日期範圍 ───────────────────────────────────────────
// 待抓日期存在 storage（backfill.dates），一天一天抓，抓完一天就移除；
// 中途瀏覽器關閉或失敗，下次開機或每小時檢查時會從剩下的日期接著抓。
const BACKFILL_MAX_DAYS = 400
async function startBackfill({ from, to, fabi, ivt }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) return { ok: false, message: '請選擇起訖日期' }
  if (!fabi && !ivt) return { ok: false, message: '請至少勾選 FABI 或 IVT' }
  const a = Date.parse(`${from}T00:00:00Z`), b = Date.parse(`${to}T00:00:00Z`)
  if (b < a) return { ok: false, message: '結束日期不能早於開始日期' }
  if (to > vnDate()) return { ok: false, message: '結束日期不能晚於今天（越南時間）' }
  const dates = []
  for (let t = a; t <= b; t += 86400_000) dates.push(new Date(t).toISOString().slice(0, 10))
  if (dates.length > BACKFILL_MAX_DAYS) return { ok: false, message: `一次最多 ${BACKFILL_MAX_DAYS} 天` }
  await chrome.storage.local.set({ backfill: { dates, fabi: !!fabi, ivt: !!ivt, total: dates.length } })
  return runBackfill('補抓')
}

async function runBackfill(trigger) {
  if (running) return { ok: false, message: '正在執行中，完成後會接著補抓' }
  running = true
  keepAlive(true)
  try {
    const cfg = await chrome.storage.local.get(['appUrl', 'key'])
    if (!cfg.appUrl || !cfg.key) throw new Error('尚未設定系統網址與連接器金鑰（點擴充套件圖示設定）')
    const app = cfg.appUrl.replace(/\/+$/, '')
    for (;;) {
      const { backfill } = await chrome.storage.local.get('backfill')
      const date = backfill?.dates?.[0]
      if (!date) break
      const left = backfill.dates.length
      await setStatus(`${trigger}中：${date}（剩 ${left}/${backfill.total} 天），請勿關閉瀏覽器`, true)
      if (backfill.fabi) await runFabi(trigger, app, cfg.key, [date])
      if (backfill.ivt) await runIvt(trigger, app, cfg.key, [date])
      const cur = (await chrome.storage.local.get('backfill')).backfill
      if (cur?.dates?.[0] === date) await chrome.storage.local.set({ backfill: { ...cur, dates: cur.dates.slice(1) } })
    }
    const { backfill } = await chrome.storage.local.get('backfill')
    const msg = `${trigger}完成：共 ${backfill?.total ?? 0} 天（${backfill?.fabi ? 'FABI ' : ''}${backfill?.ivt ? 'IVT' : ''}）`
    await chrome.storage.local.remove('backfill')
    await setStatus(msg, true)
    notify('FABI 連接器', msg)
    return { ok: true, message: msg }
  } catch (e) {
    const c = await chrome.storage.local.get(['appUrl', 'key'])
    if (c.appUrl && c.key) await reportLoginFailure(c.appUrl.replace(/\/+$/, ''), c.key, /IVT/.test(String(e?.message || e)) ? 'ivt_login' : 'fabi_login', e)
    const { backfill } = await chrome.storage.local.get('backfill')
    const msg = `${trigger}失敗（停在 ${backfill?.dates?.[0] ?? '—'}，剩 ${backfill?.dates?.length ?? 0} 天，之後會每小時自動接著抓）：${e?.message || e}`
    await setStatus(msg, false)
    notify('FABI 連接器', msg)
    return { ok: false, message: msg }
  } finally {
    running = false
    keepAlive(false)
  }
}

async function appFetch(app, key, path, init = {}) {
  const r = await fetch(app + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'x-connector-version': chrome.runtime.getManifest().version, ...(init.headers || {}) } })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || `AI-GATE 回應 ${r.status}`)
  return j
}

// 取得 FABI 分頁與登入狀態：一律在背景自己開一個 FABI 報表分頁（不用你開著的分頁：閒置太久的分頁會被瀏覽器暫停，
// 在裡面發請求會卡住），讓 FABI 網頁自己刷新登入；之後的報表請求都在這個分頁裡發出，抓完自動關閉。
async function ensureFabiAuth() {
  const keys = ['token', 'hdrs', 'tokenAt', 'company_uid', 'brand_uid']
  const startedAt = Date.now()
  await chrome.storage.local.set({ fabiSeen: { n: 0, ok: 0, last: '' } })
  const tab = await chrome.tabs.create({ url: FABI_PAGE, active: false })
  await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {})
  const createdTab = true
  try {
    for (let i = 0; i < 60; i++) {
      await sleep(1000)
      const t = await chrome.tabs.get(tab.id).catch(() => null)
      if (t?.url && /\/login/.test(t.url) && i > 5) throw new Error('FABI 未登入或登入已過期，請在這個瀏覽器開 fabi.ipos.vn 登入一次')
      const n = await chrome.storage.local.get(keys)
      if (n.token && n.tokenAt >= startedAt && n.company_uid && n.brand_uid && t?.status === 'complete') return { ...n, tabId: tab.id, createdTab }
    }
    const t = await chrome.tabs.get(tab.id).catch(() => null)
    const n = await chrome.storage.local.get(['tokenAt', 'company_uid', 'brand_uid', 'fabiSeen'])
    const seen = n.fabiSeen || {}
    throw new Error(`等不到 FABI 登入狀態，請確認在這個瀏覽器開 fabi.ipos.vn 可以正常看到報表（分頁 ${String(t?.url || '—').slice(0, 80)}／${t?.status || '—'}；`
      + `這次看到 FABI 請求 ${seen.n || 0} 筆、成功 ${seen.ok || 0} 筆、最後狀態 ${seen.last || '—'}；上次取得登入 ${n.tokenAt ? Math.round((Date.now() - n.tokenAt) / 60000) + ' 分鐘前' : '—'}；`
      + `company ${n.company_uid ? '有' : '無'}／brand ${n.brand_uid ? '有' : '無'}）`)
  } catch (e) {
    if (createdTab) chrome.tabs.remove(tab.id).catch(() => {})
    throw e
  }
}

function fabiHeaders(auth) {
  return { fabi_type: 'pos-cms', 'x-client-type': 'web', 'accept-language': 'en', ...(auth.hdrs || {}), access_token: auth.token, 'x-client-timezone': String(VN_OFFSET_MS) }
}
// FABI 單一請求：頁面內 fetch 最多 40 秒；逾時或沒有回應自動重試（最多 2 次，間隔 5、15 秒）
async function fabiGet(auth, path, params, retry = 2) {
  const url = `${/^https:/.test(path) ? path : API + path}?${new URLSearchParams(params).toString()}`
  const name = path.split('/').pop()
  let res
  try {
    [res] = await fabiExec(auth, url)
  } catch (e) {
    if (retry > 0 && /逾時/.test(String(e?.message))) {
      // 背景分頁可能被瀏覽器凍結（Edge 休眠索引標籤／記憶體節省），腳本一直不執行：重新載入 FABI 分頁喚醒後再試
      await setStatus(`執行中（FABI）：${name} 沒有回應，重新載入 FABI 分頁後重試（剩 ${retry} 次）`, true)
      await wakeFabiTab(auth)
      return fabiGet(auth, path, params, retry - 1)
    }
    throw new Error(`FABI ${name} 請求逾時（已重新載入分頁重試 2 次）。可能是瀏覽器把背景分頁休眠了：Edge 請到 設定 → 系統與效能 → 休眠索引標籤，把 fabi.ipos.vn 加入「永不讓這些網站休眠」；每小時也會自動補跑`)
  }
  return fabiParse(auth, path, params, retry, res)
}
async function wakeFabiTab(auth) {
  await chrome.tabs.update(auth.tabId, { autoDiscardable: false }).catch(() => {})
  await chrome.tabs.reload(auth.tabId).catch(() => {})
  for (let i = 0; i < 45; i++) {
    await sleep(1000)
    const t = await chrome.tabs.get(auth.tabId).catch(() => null)
    if (!t) throw new Error('FABI 分頁被關閉了')
    if (t.url && /\/login/.test(t.url) && i > 5) { const e = new Error('FABI 未登入或登入已過期，請在這個瀏覽器開 fabi.ipos.vn 登入一次'); e.authFailed = true; throw e }
    if (t.status === 'complete' && i >= 3) break
  }
  // 重新載入後 FABI 網頁會送出新請求，沿用最新登入碼
  const n = await chrome.storage.local.get(['token', 'hdrs', 'tokenAt'])
  if (n.token) Object.assign(auth, n)
  await sleep(2000)
}
function fabiExec(auth, url) {
  return withTimeout(chrome.scripting.executeScript({
    target: { tabId: auth.tabId },
    world: 'MAIN',
    // 與 FABI 網頁相同：不帶 Cookie（axios 預設）；若被拒再試一次帶 Cookie
    func: async (u, h) => {
      const tries = []
      for (const credentials of ['omit', 'include']) {
        try {
          const ctl = new AbortController()
          const timer = setTimeout(() => ctl.abort(), 40_000)
          let r, text
          try { r = await fetch(u, { headers: h, credentials, cache: 'no-store', signal: ctl.signal }); text = await r.text() } finally { clearTimeout(timer) }
          if (r.ok) return { status: r.status, text, tries }
          tries.push(`${credentials}:${r.status}`)
          if (credentials === 'include') return { status: r.status, text, tries }
        } catch (e) {
          tries.push(`${credentials}:${String(e).slice(0, 40)}`)
          if (credentials === 'include') return { status: 0, text: String(e), tries }
        }
      }
    },
    args: [url, fabiHeaders(auth)],
  }), 90_000, 'FABI 報表請求')
}
async function fabiParse(auth, path, params, retry, res) {
  if (!res?.result) {
    // 沒有拿到結果：多半是 FABI 分頁在請求途中換頁（例如被導到登入頁）或被瀏覽器暫停
    const t = await chrome.tabs.get(auth.tabId).catch(() => null)
    if (t?.url && /login|dang-nhap|signin/i.test(t.url)) { const e = new Error('FABI 未登入或登入已過期，請在這個瀏覽器開 fabi.ipos.vn 登入一次'); e.authFailed = true; throw e }
    if (retry > 0) { await sleep(3000); return fabiGet(auth, path, params, retry - 1) }
    throw new Error(`FABI 沒有回應（${path.split('/').pop()}；分頁 ${t ? String(t.url || '').replace(/^https:\/\/[^/]+/, '').slice(0, 50) + '／' + t.status : '已關閉'}），請確認 FABI 分頁可以正常開啟報表`)
  }
  const { status, text, tries = [] } = res.result
  // 連線中斷、逾時（status 0）或 FABI 伺服器錯誤（5xx）：等一下自動重試
  if ((status === 0 || status >= 500) && retry > 0) {
    await setStatus(`執行中（FABI）：${path.split('/').pop()} 回應 ${status || '中斷'}，${retry === 2 ? 5 : 15} 秒後重試`, true)
    await sleep(retry === 2 ? 5000 : 15000)
    return fabiGet(auth, path, params, retry - 1)
  }
  let j = null
  try { j = JSON.parse(text) } catch { /* 非 JSON */ }
  if (status < 200 || status >= 300) {
    const why = j?.error?.message || j?.message || text.slice(0, 160)
    const authFailed = status === 401 || status === 403 || /đăng nhập|login|token/i.test(why)
    const err = new Error(authFailed
      ? `FABI 拒絕存取（${status}：${why}；${tries.join(',')}；標頭 ${Object.keys(fabiHeaders(auth)).join('/')}；token ${String(auth.token || '').length} 字，${Math.round((Date.now() - (auth.tokenAt || 0)) / 1000)} 秒前取得），請在這個瀏覽器重新登入 fabi.ipos.vn 後再試`
      : `FABI 回應 ${status}（${path.split('/').pop()}）：${why}`)
    err.authFailed = authFailed
    throw err
  }
  return j?.data
}

// 抓越南時間某一天（00:00–23:59）
async function fetchDay(auth, date) {
  const [y, m, d] = date.split('-').map(Number)
  const start = Date.UTC(y, m - 1, d) - VN_OFFSET_MS
  const end = start + 86400_000 - 1
  const stores = await fabiGet(auth, '/api/v3/reports/sale-summary/stores', {
    company_uid: auth.company_uid, start_date: start, end_date: end, limit: 1000, by_days: 0,
    with_comparison: 1, list_brand_uid: auth.brand_uid, store_open_at: 0,
  })
  const storeRows = (stores || []).map(s => ({
    store_uid: s.store_uid, store_name: s.store_name, total_sales: s.total_sales, revenue_gross: s.revenue_gross, revenue_net: s.revenue_net,
    discount_amount: s.discount_amount, discount_extra_amount: s.discount_extra_amount, amount_discount_detail: s.amount_discount_detail,
    partner_marketing_amount: s.partner_marketing_amount, voucher_amount: s.voucher_amount, vat_amount: s.vat_amount,
    ship_fee_amount: s.ship_fee_amount, commission_amount: s.commission_amount,
  }))
  const items = {}
  const itemSecs = []
  let si = 0
  for (const s of storeRows) {
    si++
    if (si === 1 || si % 5 === 0) await setStatus(`執行中（FABI）：${date} 品項 ${si}/${storeRows.length} 店`, true)
    await sleep(400)
    const t0 = Date.now()
    let data
    try {
      data = await fabiGet(auth, '/api/v3/reports/sale-summary/items', {
        company_uid: auth.company_uid, limit: 1000, start_date: start, end_date: end, store_open_at: 0, by_days: 1,
        list_store_uid: s.store_uid, list_source_id: '',
      })
    } catch (e) {
      // 診斷：卡在第幾家店、前面各店花了多久
      throw new Error(`${date} 品項卡在第 ${si}/${storeRows.length} 店（${s.store_name}，${Math.round((Date.now() - t0) / 1000)} 秒；前面各店 ${itemSecs.join('/') || '—'} 秒）：${e?.message || e}`)
    }
    itemSecs.push(Math.round((Date.now() - t0) / 1000))
    items[s.store_uid] = (data?.list_data_item_return || []).map(it => ({
      item_id: it.item_id, item_name: it.item_name, unit_name: it.unit_name, item_type_name: it.item_type_name, item_class_name: it.item_class_name,
      quantity_sold: it.quantity_sold, revenue_gross: it.revenue_gross, revenue_net: it.revenue_net, discount_amount: it.discount_amount,
      partner_marketing_amount: it.partner_marketing_amount, commission_amount: it.commission_amount, deduct_tax_amount: it.deduct_tax_amount,
    }))
  }
  // 付款方式（B07）：先抓全品牌合計，再逐店抓；失敗不影響營收與品項
  let payments = null, payError = ''
  try {
    const payParams = (extra) => ({ company_uid: auth.company_uid, start_date: start, end_date: end, by_days: 1, list_brand_uid: auth.brand_uid, store_open_at: 0, ...extra })
    const slim = (list) => (list || []).map(p => ({
      payment_method_id: p.payment_method_id, payment_method_name: p.payment_method_name, total_bill: p.total_bill, total_count: p.total_count,
      total_amount: p.total_amount, total_payment_fee_amount: p.total_payment_fee_amount ?? p.payment_fee_amount,
    }))
    const brand = slim(await fabiGet(auth, '/api/v3/reports/sale-summary/payment-methods', payParams({})))
    const perStore = {}
    si = 0
    for (const s of storeRows) {
      si++
      if (si === 1 || si % 5 === 0) await setStatus(`執行中（FABI）：${date} 付款方式 ${si}/${storeRows.length} 店`, true)
      await sleep(300)
      perStore[s.store_uid] = slim(await fabiGet(auth, '/api/v3/reports/sale-summary/payment-methods', payParams({ list_store_uid: s.store_uid })))
    }
    // 檢查：各店加總應等於全品牌；若每店都回全品牌數字（參數無效）就不存逐店
    const sum = (list) => list.reduce((a, p) => a + (Number(p.total_amount) || 0), 0)
    const brandTotal = sum(brand)
    const storeTotal = Object.values(perStore).reduce((a, l) => a + sum(l), 0)
    const ok = Object.keys(perStore).length <= 1 || Math.abs(storeTotal - brandTotal) <= Math.max(1000, brandTotal * 0.01)
    payments = { brand, stores: ok ? perStore : null, check: { brandTotal, storeTotal, perStoreKept: ok } }
  } catch (e) {
    payments = null
    payError = String(e?.message || e).slice(0, 160)
  }
  return { date, stores: storeRows, items, payments, payError }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
// 在分頁裡執行的請求加上逾時，避免分頁被瀏覽器暫停時整個流程卡住
function withTimeout(promise, ms, what) {
  let t
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what}逾時（${Math.round(ms / 1000)} 秒），請確認分頁沒有被瀏覽器暫停後再試`)), ms) })])
    .finally(() => clearTimeout(t))
}

// ══ IVT（iPOS 進銷存）出入庫逐筆明細 ═════════════════════════════
// 沿用你在這個瀏覽器自己登入 ivt.ipos.vn 的狀態：監看 IVT 網頁自己發出、成功的 apiivt 請求，
// 取得它當下帶的登入與簽章標頭。IVT 的簽章（x-secret / x-timestamp）約 1 分鐘內有效，
// 所以每次抓之前先讓背景的 IVT 分頁重新整理一次取得新標頭，再把一天切成 48 個半小時時段同時送出。

const IVT_API = 'https://apiivt.ipos.vn'
const IVT_PAGE = 'https://ivt.ipos.vn/dashboard'
const IVT_SLOT_SEC = 1800
const IVT_PAGE_SIZE = 5000
const IVT_UPLOAD_ROWS = 1500
const IVT_CONCURRENCY = 6
const IVT_SIGN_BUDGET_MS = 40_000
const IVT_REPORTS = {
  out: { page: 'https://ivt.ipos.vn/report/balance/reports-gi-detail', path: '/api/report/v1/inventory/stock-out-details', q: 'item_uid=&item_class_uid=&from_warehouse_uid=&to_warehouse_uid=&gi_types=&customer_uid=&supplier_uid=&product_uid=' },
  in: { page: 'https://ivt.ipos.vn/report/balance/reports-gr-detail', path: '/api/report/v1/inventory/stock-in-details', q: 'item_uid=&item_class_uid=&from_warehouse_uid=&to_warehouse_uid=&gr_types=&customer_uid=&supplier_uid=' },
}
const isIvtHeader = (n) => ['accept', 'access-token', 'user-token', 'secret-key', 'x-secret', 'x-timestamp', 'x-timezone', 'language'].includes(n) || n.startsWith('device-')

const ivtPending = new Map()
const ivtRecent = [] // 最近看到的 IVT 請求（診斷用）
chrome.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    if (d.method !== 'GET') return
    ivtRecent.push({ at: Date.now(), path: new URL(d.url).pathname.split('/').slice(-2).join('/'), status: '送出' })
    if (ivtRecent.length > 30) ivtRecent.shift()
    const hdrs = {}
    for (const x of d.requestHeaders || []) {
      const n = x.name.toLowerCase()
      if (x.value && isIvtHeader(n)) hdrs[n] = x.value
    }
    if (!hdrs['access-token'] || !hdrs['x-secret'] || !hdrs['x-timestamp']) return
    const path = new URL(d.url).pathname
    ivtPending.set(d.requestId, { hdrs, path })
    if (ivtPending.size > 200) ivtPending.delete(ivtPending.keys().next().value)
    // 報表 API：IVT 網頁一送出就記下標頭（簽章在送出時就有效，不必等報表查詢跑完）
    if (Object.values(IVT_REPORTS).some(r => r.path === path)) {
      const ts = Number(hdrs['x-timestamp']) || 0
      chrome.storage.local.get('ivtByPath').then(({ ivtByPath }) => {
        const byPath = ivtByPath || {}
        if (ts > (byPath[path]?.ts || 0)) {
          byPath[path] = { hdrs, ts, at: Date.now() }
          chrome.storage.local.set({ ivtByPath: byPath })
        }
      })
    }
  },
  { urls: [`${IVT_API}/*`] },
  ['requestHeaders', 'extraHeaders'],
)
chrome.webRequest.onCompleted.addListener(
  async (d) => {
    const p = ivtPending.get(d.requestId)
    ivtPending.delete(d.requestId)
    ivtRecent.push({ at: Date.now(), path: new URL(d.url).pathname.split('/').slice(-2).join('/'), status: String(d.statusCode) })
    if (ivtRecent.length > 30) ivtRecent.shift()
    if (!p || d.statusCode < 200 || d.statusCode >= 300) return
    const { hdrs } = p
    const ts = Number(hdrs['x-timestamp']) || 0
    const { ivtTs } = await chrome.storage.local.get('ivtTs')
    if (ts > (ivtTs || 0)) chrome.storage.local.set({ ivtHdrs: hdrs, ivtTs: ts, ivtSeen: true, ivtSeenAt: Date.now() })
  },
  { urls: [`${IVT_API}/*`] },
)
chrome.webRequest.onErrorOccurred.addListener((d) => { ivtPending.delete(d.requestId) }, { urls: [`${IVT_API}/*`] })

async function runIvt(trigger, app, key, only) {
  const { ivtSeen } = await chrome.storage.local.get('ivtSeen')
  if (!ivtSeen) {
    if (only) throw new Error('尚未偵測到 IVT 登入，請在這個瀏覽器開 ivt.ipos.vn 登入一次')
    return 'IVT：尚未偵測到 IVT 登入，略過（有使用 IVT 的話，請在這個瀏覽器開 ivt.ipos.vn 登入一次）'
  }
  const dates = only || (await appFetch(app, key, '/api/connector/ivt/plan')).dates || []
  if (!dates.length) { await chrome.storage.local.set({ ivtLastSuccessDay: vnDate() }); return 'IVT：沒有需要抓的日期' }

  const state = { tabs: {} } // 出庫、入庫各用一個報表分頁，避免每次換方向都重新載入整頁
  const done = []
  try {
    for (const date of dates) {
      const line = []
      for (const dir of ['out', 'in']) {
        await setStatus(`${trigger}執行中（IVT）：${date} ${dir === 'out' ? '出庫' : '入庫'}（第 ${done.length + 1}/${dates.length} 天），請勿關閉 IVT 分頁`, true)
        const { rows, expected } = await fetchIvtDay(state, date, dir)
        const parts = Math.max(1, Math.ceil(rows.length / IVT_UPLOAD_ROWS))
        let total = 0
        for (let p = 0; p < parts; p++) {
          const slice = rows.slice(p * IVT_UPLOAD_ROWS, (p + 1) * IVT_UPLOAD_ROWS)
          const res = await appFetch(app, key, '/api/connector/ivt/ingest', {
            method: 'POST',
            body: JSON.stringify({ date, direction: dir, part: p, parts, expected, received: p * IVT_UPLOAD_ROWS, rows: slice }),
          })
          if (res.total != null) total = res.total
        }
        // 完整逐筆存到 Google Drive（CSV，gzip 壓縮）
        const files = await archiveIvtDay(app, key, date, dir, rows)
        line.push(`${dir === 'out' ? '出庫' : '入庫'} ${total.toLocaleString('vi-VN')} 筆${total !== expected ? `（IVT 顯示 ${expected}）` : ''}，Drive ${files} 檔`)
      }
      done.push(`${date}：${line.join(' / ')}`)
    }
  } finally {
    for (const st of Object.values(state.tabs)) if (st.tabId) chrome.tabs.remove(st.tabId).catch(() => {})
  }
  if (!only) await chrome.storage.local.set({ ivtLastSuccessDay: vnDate() })
  return `IVT\n${done.join('\n')}`
}

// 讓背景的 IVT 分頁（自己開的，不動你開著的分頁）打開對應的報表頁（Chi tiết xuất／Chi tiết nhập），
// 等 IVT 網頁自己發出報表請求，取得它剛簽好的標頭（IVT 簽章與 API 路徑綁定，且約 1 分鐘內有效）。
// 報表頁若沒有自動查詢，會在頁面上按一次「Lọc」（只按查詢，不做登入）。
async function freshIvtHeaders(state, dir, day0) {
  const rep = IVT_REPORTS[dir]
  const pagePath = new URL(rep.page).pathname
  const query = { results_per_page: '50', page: '1', from_date: String(day0 * 1000), to_date: String((day0 + 86399) * 1000) }
  const url = `${rep.page}?${new URLSearchParams(query)}`
  const name = dir === 'out' ? 'Chi tiết xuất' : 'Chi tiết nhập'
  const startedAt = Date.now()
  const waitHit = async (seconds, onTick) => {
    for (let i = 0; i < seconds; i++) {
      await sleep(1000)
      const t = await chrome.tabs.get(state.tabId).catch(() => null)
      if (!t) throw new Error('IVT 分頁被關閉了')
      if (t.url && /\/login/.test(t.url) && i > 5) throw new Error('IVT 未登入或登入已過期，請在這個瀏覽器開 ivt.ipos.vn 登入一次')
      const { ivtByPath } = await chrome.storage.local.get('ivtByPath')
      const hit = ivtByPath?.[rep.path]
      if (hit && hit.at >= startedAt) return { hdrs: hit.hdrs, at: hit.at }
      if (onTick) await onTick(i, t)
    }
    return null
  }
  // 讓已載入的報表頁用它自己的路由重新查詢（等同在頁面上換條件查詢，不重新載入整頁）
  const routeQuery = async () => {
    const [r] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: state.tabId },
      world: 'MAIN',
      injectImmediately: true,
      func: (path, q) => {
        const vm = document.querySelector('#app')?.__vue__
        const router = vm?.$router
        if (!router || location.pathname !== path) return false
        router.push({ path, query: { ...q, time: String(Date.now()) } }).catch(() => {})
        return true
      },
      args: [pagePath, query],
    }), 10_000, '報表頁查詢').catch(() => [{ result: false }])
    return !!r?.result
  }
  // 按頁面上的「Lọc」；回傳診斷（有沒有找到、是否停用、頁面上的按鈕文字），失敗時放進錯誤訊息
  let lastClick = '未按'
  const clickFilter = async () => {
    const [r] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: state.tabId },
      world: 'MAIN',
      injectImmediately: true,
      func: () => {
        // 越南文可能是組合字（NFD），比對前先正規化
        const txt = (x) => (x.textContent || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
        const visible = (x) => !!(x.offsetWidth || x.offsetHeight || x.getClientRects().length)
        const all = Array.from(document.querySelectorAll('button, .el-button, [role="button"], a.btn, .btn, input[type="submit"], input[type="button"]')).filter(visible)
        const val = (x) => txt(x) || String(x.value || '').normalize('NFC').trim().toLowerCase()
        const el = all.find(x => val(x) === 'lọc') || all.find(x => /^(lọc|tìm kiếm|tìm|filter|search)\b/.test(val(x)))
        const names = all.map(val).filter(Boolean).slice(0, 12).join('|')
        const loading = document.querySelectorAll('.el-loading-mask, .loading, .spinner, [class*="loading"]').length
        if (!el) return { found: false, names, loading }
        const disabled = !!(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('is-disabled'))
        if (!disabled) {
          el.scrollIntoView({ block: 'center' })
          for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }))
          el.click()
        }
        return { found: true, disabled, text: val(el), names, loading }
      },
    }), 10_000, '按 Lọc').catch((e) => [{ result: { error: String(e?.message || e).slice(0, 80) } }])
    const d = r?.result || {}
    lastClick = d.error ? `按 Lọc 失敗：${d.error}` : !d.found ? `找不到 Lọc 按鈕（頁面按鈕：${d.names || '無'}；載入中元素 ${d.loading}）` : d.disabled ? `Lọc 按鈕停用中（載入中元素 ${d.loading}）` : `已按「${d.text}」（載入中元素 ${d.loading}）`
    return !!d.found && !d.disabled
  }
  // IVT 網頁最近 8 秒沒有新請求（清單載完、頁面閒置）
  const pageIdle = () => { const last = ivtRecent[ivtRecent.length - 1]; return !last || Date.now() - last.at > 8000 }

  // 1. 分頁已經停在這張報表：直接用頁面路由重新查詢（最快）
  if (state.tabId) {
    const t = await chrome.tabs.get(state.tabId).catch(() => null)
    if (!t) state.tabId = null
    else if (t.status === 'complete' && t.url && new URL(t.url).pathname === pagePath) {
      await setStatus(`執行中（IVT）：在 ${name} 報表頁重新查詢以取得簽章`, true)
      if (await routeQuery()) {
        const hit = await waitHit(20)
        if (hit) return hit
      }
      // 報表頁換路由不一定會自動查詢：改按頁面上的「Lọc」
      await clickFilter()
      const hit = await waitHit(25)
      if (hit) return hit
    }
  }
  // 2. 開啟（或換到）報表頁：報表頁第一次載入要先讀品項、倉庫等清單，可能要 1～2 分鐘
  await setStatus(`執行中（IVT）：開啟 ${name} 報表頁，等 IVT 網頁查詢以取得簽章（第一次載入最多約 3 分半）`, true)
  if (state.tabId) await chrome.tabs.update(state.tabId, { url })
  else {
    state.tabId = (await chrome.tabs.create({ url, active: false })).id
    await chrome.tabs.update(state.tabId, { autoDiscardable: false }).catch(() => {})
  }
  let tries = 0
  // IVT 報表頁載入後不一定自動查詢：等頁面清單載完（閒置）後按「Lọc」，沒反應就每 20 秒再試（最多 6 次），中間穿插路由重新查詢
  let lastTry = 0
  const hit = await waitHit(210, async (i, t) => {
    if (t.status !== 'complete' || i < 15 || tries >= 6 || i - lastTry < 20) return
    if (!pageIdle() && i < 90) return
    tries++
    lastTry = i
    if (tries % 2 === 0) { await routeQuery(); await sleep(3000) }
    await clickFilter()
  })
  if (hit) return hit
  const t = await chrome.tabs.get(state.tabId).catch(() => null)
  const seen = ivtRecent.filter(x => x.at >= startedAt).map(x => `${x.path}:${x.status}`).slice(-8).join('、') || '無'
  throw new Error(`等不到 IVT 報表請求（${name}），請確認在這個瀏覽器開 ivt.ipos.vn 報表頁可以正常查詢`
    + `（分頁 ${String(t?.url || '—').replace('https://ivt.ipos.vn', '').slice(0, 60)}／${t?.status || '—'}；重新查詢 ${tries} 次；最後一次：${lastClick}；這段時間的 IVT 請求：${seen}）`)
}

// 在 IVT 報表分頁裡發一個請求（與 IVT 網頁相同來源），單一請求最多 30 秒
async function ivtPageFetch(tabId, url, h) {
  const [res] = await withTimeout(chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async (u, hh) => {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 30_000)
      try {
        const r = await fetch(u, { headers: hh, credentials: 'omit', cache: 'no-store', signal: ctl.signal })
        return { status: r.status, text: await r.text() }
      } catch (e) {
        return { status: 0, text: String(e).slice(0, 160) }
      } finally { clearTimeout(timer) }
    },
    args: [url, h],
  }), 40_000, 'IVT 單一請求').catch(e => [{ result: { status: 0, text: `timeout ${e.message}` } }])
  return res?.result || { status: 0, text: '沒有回應' }
}

// 抓越南時間某一天某方向的全部明細：一天切 48 個半小時時段；每輪拿到 IVT 網頁剛簽好的標頭後，
// 同時最多 IVT_CONCURRENCY 個請求，簽章取得 IVT_SIGN_BUDGET_MS 後不再開始新時段；
// 逾時或簽章過期的時段下一輪換新簽章重抓，同一時段逾時兩次就再切成 5 分鐘的小時段
async function fetchIvtDay(state, date, dir) {
  const [y, m, d] = date.split('-').map(Number)
  const day0 = Math.floor((Date.UTC(y, m - 1, d) - VN_OFFSET_MS) / 1000)
  const rep = IVT_REPORTS[dir]
  const base = IVT_API + rep.path
  const st = state.tabs[dir] || (state.tabs[dir] = { tabId: null })
  const strip = (o) => { const r = {}; for (const k in o) { const v = o[k]; if (v !== null && v !== undefined && v !== '') r[k] = v } return r }
  let items = Array.from({ length: 86400 / IVT_SLOT_SEC }, (_, i) => ({ from: day0 + i * IVT_SLOT_SEC, to: day0 + (i + 1) * IVT_SLOT_SEC - 1, slow: 0, hard: 0 }))
  const done = []
  let lastErr = ''

  const fetchSlot = async (it, hdrs, stopAt) => {
    const rows = []
    let cursor = '', expected = null
    for (let page = 0; page < 50; page++) {
      if (Date.now() > stopAt) return { retry: true, why: '簽章時間到' }
      const url = `${base}?from_date=${it.from}&to_date=${it.to}&${rep.q}&page_size=${IVT_PAGE_SIZE}${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`
      const r = await ivtPageFetch(st.tabId, url, hdrs)
      if (r.status !== 200) {
        if (/SIGN_TIME_SKEW/.test(r.text)) return { retry: true, why: 'SIGN_TIME_SKEW' }
        if (r.status === 0) return { retry: true, slow: true, why: r.text }
        return { error: `${r.status} ${r.text.slice(0, 160)}` }
      }
      let j
      try { j = JSON.parse(r.text) } catch { return { error: `回應不是 JSON：${r.text.slice(0, 80)}` } }
      const data = Array.isArray(j.data) ? j.data : []
      if (expected === null) expected = Number(j.num_results) || 0
      for (const x of data) rows.push(strip(x))
      cursor = j.next_cursor
      if (!cursor || !data.length) return { rows, expected }
    }
    return { error: '分頁超過 50 次' }
  }

  for (let attempt = 0; attempt < 25 && items.length; attempt++) {
    const { hdrs, at } = await freshIvtHeaders(st, dir, day0)
    const startBy = at + IVT_SIGN_BUDGET_MS
    const stopAt = at + IVT_SIGN_BUDGET_MS + 15_000
    await setStatus(`執行中（IVT）：${date} ${dir === 'out' ? '出庫' : '入庫'}，第 ${attempt + 1} 輪，已完成 ${done.length} 段、剩 ${items.length} 段`, true)
    const queue = items.slice()
    const next = []
    const worker = async () => {
      while (queue.length && Date.now() < startBy) {
        const it = queue.shift()
        const r = await fetchSlot(it, hdrs, stopAt)
        if (r.rows) { done.push(r); continue }
        if (r.error) {
          lastErr = r.error
          if (++it.hard >= 3) throw new Error(`${date} ${dir === 'out' ? '出庫' : '入庫'}時段 ${new Date((it.from + 7 * 3600) * 1000).toISOString().slice(11, 16)} 抓不到：${r.error}`)
          next.push(it)
          continue
        }
        lastErr = r.why || lastErr
        if (r.slow && ++it.slow >= 2 && it.to - it.from + 1 > 300) {
          // 同一時段逾時兩次：切成 5 分鐘的小時段
          for (let f = it.from; f <= it.to; f += 300) next.push({ from: f, to: Math.min(it.to, f + 299), slow: 0, hard: 0 })
        } else next.push(it)
      }
    }
    await Promise.all(Array.from({ length: IVT_CONCURRENCY }, worker))
    items = [...next, ...queue]
  }
  if (items.length) throw new Error(`${date} ${dir === 'out' ? '出庫' : '入庫'}還有 ${items.length} 段抓不到：${lastErr}`)
  const rows = []
  let expected = 0
  for (const r of done) { expected += r.expected || 0; for (const x of r.rows) rows.push(x) }
  return { rows, expected }
}

// ── IVT 完整逐筆存檔：轉成 CSV（UTF-8 BOM）並 gzip，每個檔壓縮後不超過約 3.5MB（伺服器單次上傳上限 4.5MB）
const IVT_ARCHIVE_MAX_BYTES = 3.5 * 1024 * 1024

function ivtCsv(rows) {
  const cols = []
  const seen = new Set()
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); cols.push(k) }
  const cell = (v) => {
    if (v === null || v === undefined) return ''
    const t = typeof v === 'object' ? JSON.stringify(v) : String(v)
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t
  }
  const out = ['\uFEFF' + cols.join(',')]
  for (const r of rows) out.push(cols.map(c => cell(r[c])).join(','))
  return out.join('\r\n')
}
async function gzipText(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function archiveIvtDay(app, key, date, dir, rows) {
  let chunks = [rows]
  let blobs = [await gzipText(ivtCsv(rows))]
  for (let k = 2; blobs.some(b => b.byteLength > IVT_ARCHIVE_MAX_BYTES) && k <= 50; k++) {
    const per = Math.ceil(rows.length / k)
    chunks = Array.from({ length: k }, (_, i) => rows.slice(i * per, (i + 1) * per)).filter(c => c.length)
    blobs = await Promise.all(chunks.map(c => gzipText(ivtCsv(c))))
  }
  for (let i = 0; i < blobs.length; i++) {
    const qs = new URLSearchParams({ date, direction: dir, idx: String(i), total: String(blobs.length), rows: String(chunks[i].length) })
    const r = await fetch(`${app}/api/connector/ivt/archive?${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/gzip', Authorization: `Bearer ${key}`, 'x-connector-version': chrome.runtime.getManifest().version },
      body: blobs[i],
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(`Drive 存檔失敗：${j.error || r.status}`)
  }
  return blobs.length
}


// ── TPBank Biz：在使用者已登入的分頁裡，用網銀剛送出時的標頭與查詢內容，各重送一次唯讀查詢（每頁 5 筆），
// 回應遮罩後放進樣本，供開發者確認欄位。不登入、不存帳密、不發起任何交易。
const TPB_SECRET_KEY = /token|password|passwd|otp|secret|session|authorization|cookie|signature|pin/i
function tpbClean(v, key = '') {
  if (TPB_SECRET_KEY.test(key)) return '***'
  if (Array.isArray(v)) return v.slice(0, 5).map((x) => tpbClean(x))
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = tpbClean(v[k], k); return o }
  if (typeof v === 'string') return tpbMask(v)
  return v
}
async function tpbProbe() {
  const { tpbHdrs, tpbTpl } = await chrome.storage.session.get(['tpbHdrs', 'tpbTpl'])
  if (!tpbHdrs?.headers) return { ok: false, error: '還沒取得 TPBank 登入狀態：請在這個瀏覽器登入 biz.tpb.vn 並點開交易列表' }
  const tab = await chrome.tabs.get(tpbHdrs.tabId).catch(() => null)
  if (!tab || !/^https:\/\/biz\.tpb\.vn\//.test(tab.url || '')) return { ok: false, error: 'TPBank 分頁已關閉，請重新開啟並點開交易列表' }
  const reqs = []
  for (const [key, q] of Object.entries(TPB_QUERIES)) {
    let body = null
    if (q.method === 'POST') {
      const tpl = tpbTpl?.[key]?.body
      if (!tpl) { reqs.push({ key, skip: '網銀還沒送過這個查詢（請點開對應頁面）' }); continue }
      try {
        const b = JSON.parse(tpl)
        if (b.paging) b.paging = { ...b.paging, page: 0, size: 5 }
        if (b.page && typeof b.page === 'object') b.page = { ...b.page, pageIndex: 0, pageSize: 5 }
        body = JSON.stringify(b)
      } catch { body = tpl }
    }
    reqs.push({ key, url: TPB_BASE + q.suffix + (q.qs || ''), method: q.method, body })
  }
  const [res] = await withTimeout(chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: async (list, h) => {
      const out = []
      for (const r of list) {
        if (r.skip) { out.push(r); continue }
        try {
          const headers = { ...h }
          if (r.body && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'
          const resp = await fetch(r.url, { method: r.method, headers, body: r.body || undefined, credentials: 'include', cache: 'no-store' })
          out.push({ key: r.key, status: resp.status, text: (await resp.text()).slice(0, 200_000) })
        } catch (e) { out.push({ key: r.key, error: String(e).slice(0, 200) }) }
      }
      return out
    },
    args: [reqs, tpbHdrs.headers],
  }), 60_000, 'TPBank 查詢')
  const results = (res?.result || []).map((r) => {
    let parsed = r.text
    try { parsed = JSON.parse(r.text) } catch { parsed = r.text ? tpbMask(String(r.text).slice(0, 2000)) : r.text }
    return { key: r.key, skip: r.skip, status: r.status, error: r.error, response: tpbClean(parsed) }
  })
  return { ok: true, headerNames: Object.keys(tpbHdrs.headers), headersAgeSec: Math.round((Date.now() - tpbHdrs.at) / 1000), results }
}

// ── TPBank Biz 同步：在使用者已登入的網銀分頁內，沿用網銀自己送出時的標頭，唯讀查詢交易明細與繳費紀錄，送進 AI-GATE。
// 網銀登入約一小時內有效：只在分頁開著且最近有網銀請求時同步（打開網銀時自動同步，之後每小時一次），不登入、不發起任何交易。
const TPB_SYNC_EVERY_MS = 60 * 60_000
const TPB_HDR_FRESH_MS = 40 * 60_000
const TPB_CHUNK_DAYS = 31
const TPB_PAGE_SIZE = 100
const TPB_UPLOAD_ROWS = 1000
const TPB_DEFAULT_BILLS = { conditions: [{ condition: 'UDF4', value: '' }, { condition: 'UDF3', value: '' }], searchType: 'DBS_PAYMENT', requestType: ['PAYMENT_BILL', 'PAYMENT_BILL_PERIODIC', 'PAYMENT_BILL_PERIODIC_CANCEL', 'PAYMENT_DIFF'], transStatus: [], checker: [], maker: [], transactionCode: '' }
let tpbSyncing = false
const ymdAdd = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)
const toDmy = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`

async function tpbSetStatus(text, ok) {
  await chrome.storage.local.set({ tpbStatus: { text, ok: !!ok, at: Date.now() } })
}

// 在網銀分頁內送一個唯讀查詢（每次一個 executeScript，避免單次卡太久）
// 每次查詢前都取網銀最新送出的標頭（網銀會定期換 Authorization）。
// 先原樣沿用；401／403 時改用頁面目前的 XSRF-TOKEN cookie 覆蓋 X-XSRF-TOKEN 再試；仍失敗等 3 秒換最新標頭再試一次
async function tpbCall(tabId, _headers, key, body) {
  const q = TPB_QUERIES[key]
  const once = async (useCookieXsrf) => {
    const { tpbHdrs } = await chrome.storage.session.get('tpbHdrs')
    const [res] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async (url, method, h, b, useXsrf) => {
        const ctl = new AbortController()
        const t = setTimeout(() => ctl.abort(), 45_000)
        try {
          const headers = { ...h }
          if (useXsrf) {
            const xsrf = (document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/) || [])[1]
            if (!xsrf) return { status: -1 }
            for (const k of Object.keys(headers)) if (k.toLowerCase() === 'x-xsrf-token') delete headers[k]
            headers['X-XSRF-TOKEN'] = decodeURIComponent(xsrf)
          }
          if (b && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'
          const r = await fetch(url, { method, headers, body: b || undefined, credentials: 'include', cache: 'no-store', signal: ctl.signal })
          return { status: r.status, text: await r.text() }
        } catch (e) { return { status: 0, error: String(e).slice(0, 200) } } finally { clearTimeout(t) }
      },
      args: [TPB_BASE + q.suffix + (q.qs || ''), q.method, tpbHdrs?.headers || _headers, body ? JSON.stringify(body) : null, !!useCookieXsrf],
    }), 60_000, `TPBank ${key}`)
    return { ...(res?.result || {}), age: tpbHdrs ? Math.round((Date.now() - tpbHdrs.at) / 1000) : null }
  }
  const denied = (x) => x.status === 401 || x.status === 403
  const tried = []
  let r = await once(false)
  tried.push(r.status)
  if (denied(r)) { const c = await once(true); if (c.status !== -1) { tried.push(`xsrf:${c.status}`); r = c } }
  if (denied(r)) { await sleep(3000); r = await once(false); tried.push(r.status) }
  const detail = () => tpbMask(String(r.text || r.error || '').replace(/\s+/g, ' ').slice(0, 120))
  if (denied(r)) throw new Error(`TPBank 拒絕查詢（${key}；${tried.join('→')}；標頭取得於 ${r.age ?? '—'} 秒前）：${detail() || '無內容'}。網銀可能已登出或閒置過久：請在網銀點一下交易列表後按「立即同步 TPBank」`)
  if (r.status !== 200) throw new Error(`TPBank ${key} 查詢失敗（${r.status || '無回應'}）：${detail()}`)
  try { return JSON.parse(r.text) } catch { throw new Error(`TPBank ${key} 回應格式錯誤`) }
}

// 開著網銀且最近有網銀請求、距上次同步超過一小時 → 自動同步
async function maybeTpbAutoSync() {
  if (tpbSyncing) return
  const { tpbHdrs } = await chrome.storage.session.get('tpbHdrs')
  if (!tpbHdrs?.headers || Date.now() - tpbHdrs.at > TPB_HDR_FRESH_MS) return
  const { tpbLastSyncAt, appUrl, key } = await chrome.storage.local.get(['tpbLastSyncAt', 'appUrl', 'key'])
  if (!appUrl || !key || (tpbLastSyncAt && Date.now() - tpbLastSyncAt < TPB_SYNC_EVERY_MS)) return
  tpbSync('自動').catch(() => {})
}

async function tpbSync(trigger) {
  if (tpbSyncing) return 'TPBank：同步進行中'
  const cfg = await chrome.storage.local.get(['appUrl', 'key'])
  if (!cfg.appUrl || !cfg.key) throw new Error('尚未設定系統網址與連接器金鑰（點擴充套件圖示設定）')
  const app = cfg.appUrl.replace(/\/+$/, '')
  const { tpbHdrs, tpbTpl } = await chrome.storage.session.get(['tpbHdrs', 'tpbTpl'])
  if (!tpbHdrs?.headers) return null // 沒開過網銀：略過
  const tab = await chrome.tabs.get(tpbHdrs.tabId).catch(() => null)
  if (!tab || !/^https:\/\/biz\.tpb\.vn\//.test(tab.url || '')) return null // 網銀分頁已關閉：略過
  let tpl = null
  for (const k of ['history', 'summary']) { try { if (tpbTpl?.[k]?.body) { tpl = JSON.parse(tpbTpl[k].body); break } } catch {} }
  if (!tpl?.accountNumber) {
    const msg = 'TPBank：請在網銀點開一次帳戶的交易列表，之後就會自動同步'
    await tpbSetStatus(msg, false)
    return msg
  }
  let billsTpl = TPB_DEFAULT_BILLS
  try { if (tpbTpl?.bills?.body) billsTpl = JSON.parse(tpbTpl.bills.body) } catch {}

  tpbSyncing = true
  keepAlive(true)
  try {
    const account = String(tpl.accountNumber)
    const plan = await appFetch(app, cfg.key, `/api/connector/bank/tpbank/plan?account=${encodeURIComponent(account)}`)
    const { from, to } = plan
    const base = {}
    for (const k of ['accountNumber', 'amountFlow', 'transactionType', 'counterAccountNumber', 'accountName', 'fromAmount', 'toAmount', 'transactionCode', 'description', 'categoryIds']) if (k in tpl) base[k] = tpl[k]
    Object.assign(base, { amountFlow: 'ALL', transactionType: 'ALL', counterAccountNumber: '', accountName: '', fromAmount: 0, toAmount: 0, transactionCode: '', description: '', categoryIds: [] })
    let nTx = 0, nBill = 0, lastSummary = null
    const chunks = []
    for (let a = from; a <= to; a = ymdAdd(a, TPB_CHUNK_DAYS)) chunks.push([a, ymdAdd(a, TPB_CHUNK_DAYS - 1) < to ? ymdAdd(a, TPB_CHUNK_DAYS - 1) : to])
    for (let ci = 0; ci < chunks.length; ci++) {
      const [a, b] = chunks[ci]
      await tpbSetStatus(`${trigger}同步中：${a}～${b}（${ci + 1}/${chunks.length}）`, true)
      const range = { ...base, fromDate: toDmy(a), toDate: toDmy(b) }
      const sum = await tpbCall(tab.id, tpbHdrs.headers, 'summary', range)
      lastSummary = { from: a, to: b, total: sum.total, totalDebit: sum.totalDebit, totalCredit: sum.totalCredit, beginningBalance: sum.beginningBalance, endingBalance: sum.endingBalance }
      const total = Number(sum.total) || 0
      const seen = new Map()
      let size = TPB_PAGE_SIZE
      for (let p = 0; seen.size < total && p < 1000; p++) {
        let r
        try { r = await tpbCall(tab.id, tpbHdrs.headers, 'history', { ...range, paging: { page: p, size }, maxEntryNo: sum.maxEntryNo }) } catch (e) {
          if (p === 0 && size !== 25) { size = 25; p = -1; continue } // 網銀不接受每頁 100 筆（可能回 400／403）就改回網頁預設的 25 筆
          throw e
        }
        const list = r.casaHisoryList || []
        if (!list.length) break
        for (const x of list) seen.set(String(x.entryNo), x)
      }
      if (seen.size < total) throw new Error(`TPBank ${a}～${b} 只取得 ${seen.size}/${total} 筆，下次再補`)
      const bills = new Map()
      for (let p = 0, pages = 1; p < pages && p < 200; p++) {
        const r = await tpbCall(tab.id, tpbHdrs.headers, 'bills', { ...billsTpl, fromDate: toDmy(a), toDate: toDmy(b), page: { pageIndex: p, pageSize: 25 } })
        pages = Number(r.page?.totalPage) || 0
        for (const x of r.approvals || []) bills.set(String(x.requestId), x)
      }
      const txs = [...seen.values()]
      const billList = [...bills.values()]
      const last = ci === chunks.length - 1
      for (let i = 0; i === 0 || i < txs.length; i += TPB_UPLOAD_ROWS) {
        const lastPart = i + TPB_UPLOAD_ROWS >= txs.length
        await appFetch(app, cfg.key, '/api/connector/bank/tpbank/ingest', {
          method: 'POST',
          body: JSON.stringify({ account, from, to, final: last && lastPart, transactions: txs.slice(i, i + TPB_UPLOAD_ROWS), bills: lastPart ? billList : [], summary: lastSummary }),
        })
      }
      nTx += txs.length; nBill += billList.length
    }
    await chrome.storage.local.set({ tpbLastSyncAt: Date.now() })
    const msg = `TPBank：${from}～${to} 交易 ${nTx} 筆、繳費 ${nBill} 筆`
    await tpbSetStatus(`${trigger}完成：${msg}`, true)
    return msg
  } catch (e) {
    await tpbSetStatus(`${trigger}失敗：${e?.message || e}`, false)
    throw e
  } finally {
    tpbSyncing = false
    keepAlive(false)
  }
}
