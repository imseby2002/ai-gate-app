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
    if (d.method !== 'GET') return
    const u = new URL(d.url)
    if (/\/auth\//.test(u.pathname)) return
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
    if (!p || d.statusCode < 200 || d.statusCode >= 300) return
    const patch = { token: p.token, hdrs: p.hdrs, tokenAt: Date.now() }
    if (p.company_uid) patch.company_uid = p.company_uid
    if (p.brand_uid) patch.brand_uid = p.brand_uid
    chrome.storage.local.set(patch)
  },
  { urls: [`${API}/*`] },
)
chrome.webRequest.onErrorOccurred.addListener((d) => { pending.delete(d.requestId) }, { urls: [`${API}/*`] })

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
  if (a.name === 'catchup') maybeCatchUp()
})

const vnDate = (ms = Date.now()) => new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10)

// 開機或每小時檢查：上次成功不是今天（越南時間）就補跑一次，伺服器會決定缺哪些日期
async function maybeCatchUp() {
  const { lastSuccessDay } = await chrome.storage.local.get('lastSuccessDay')
  if (lastSuccessDay !== vnDate()) run('補跑')
}

// ── 主流程 ─────────────────────────────────────────────────
let running = false
chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg?.type === 'run') { run('手動').then(r => reply(r)); return true }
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
  try {
    const cfg = await chrome.storage.local.get(['appUrl', 'key'])
    if (!cfg.appUrl || !cfg.key) throw new Error('尚未設定系統網址與連接器金鑰（點擴充套件圖示設定）')
    const app = cfg.appUrl.replace(/\/+$/, '')

    const plan = await appFetch(app, cfg.key, '/api/connector/pos/plan')
    const dates = plan.dates || []
    if (!dates.length) { await setStatus(`${trigger}：沒有需要抓的日期`, true); return { ok: true } }

    await setStatus(`${trigger}執行中：共 ${dates.length} 天（${dates[0]}～${dates[dates.length - 1]}），請勿關閉 FABI 分頁`, true)
    const auth = await ensureFabiAuth(false)
    const done = []
    try {
      for (const date of dates) {
        const r = await fetchDay(auth, date)
        const res = await appFetch(app, cfg.key, '/api/connector/pos/ingest', { method: 'POST', body: JSON.stringify(r) })
        done.push(`${date}：${res.stores} 店 / Net ${Math.round(res.net).toLocaleString('vi-VN')}${res.unmapped?.length ? `（${res.unmapped.length} 店未對應）` : ''}`)
        await setStatus(`${trigger}執行中：已完成 ${done.length}/${dates.length} 天（最新 ${date}），請勿關閉 FABI 分頁`, true)
      }
    } finally {
      if (auth.createdTab) chrome.tabs.remove(auth.tabId).catch(() => {})
    }
    await chrome.storage.local.set({ lastSuccessDay: vnDate() })
    const msg = `${trigger}完成：\n${done.join('\n')}`
    await setStatus(msg, true)
    return { ok: true, message: msg }
  } catch (e) {
    const msg = `${trigger}失敗：${e?.message || e}`
    await setStatus(msg, false)
    notify('FABI 連接器', msg)
    return { ok: false, message: msg }
  } finally {
    running = false
  }
}

async function appFetch(app, key, path, init = {}) {
  const r = await fetch(app + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'x-connector-version': chrome.runtime.getManifest().version, ...(init.headers || {}) } })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || `AI-GATE 回應 ${r.status}`)
  return j
}

// 取得 FABI 分頁與登入狀態：優先用已開著的 FABI 分頁；沒有就在背景開一個報表分頁，讓 FABI 網頁自己刷新登入。
// 之後的報表請求都在這個 FABI 分頁裡發出（與 FABI 網頁自己發的請求完全相同的來源與 Cookie）。
async function ensureFabiAuth(force, tabId) {
  const keys = ['token', 'hdrs', 'tokenAt', 'company_uid', 'brand_uid']
  const tabs = await chrome.tabs.query({ url: 'https://fabi.ipos.vn/*' })
  const open = tabs.find(t => t.id === tabId) || tabs.find(t => t.id && !/\/login/.test(t.url || ''))
  const s = await chrome.storage.local.get(keys)
  if (!force && open && s.token && s.hdrs && s.company_uid && s.brand_uid && Date.now() - (s.tokenAt || 0) < 20 * 60_000) {
    return { ...s, tabId: open.id, createdTab: false }
  }
  const startedAt = Date.now()
  const tab = open ? await chrome.tabs.reload(open.id).then(() => open) : await chrome.tabs.create({ url: FABI_PAGE, active: false })
  const createdTab = !open
  try {
    for (let i = 0; i < 60; i++) {
      await sleep(1000)
      const t = await chrome.tabs.get(tab.id).catch(() => null)
      if (t?.url && /\/login/.test(t.url) && i > 5) throw new Error('FABI 未登入或登入已過期，請在這個瀏覽器開 fabi.ipos.vn 登入一次')
      const n = await chrome.storage.local.get(keys)
      if (n.token && n.tokenAt >= startedAt && n.company_uid && n.brand_uid && t?.status === 'complete') return { ...n, tabId: tab.id, createdTab }
    }
    throw new Error('等不到 FABI 登入狀態，請確認 fabi.ipos.vn 可以正常開啟')
  } catch (e) {
    if (createdTab) chrome.tabs.remove(tab.id).catch(() => {})
    throw e
  }
}

function fabiHeaders(auth) {
  return { fabi_type: 'pos-cms', 'x-client-type': 'web', 'accept-language': 'en', ...(auth.hdrs || {}), access_token: auth.token, 'x-client-timezone': String(VN_OFFSET_MS) }
}
async function fabiGet(auth, path, params) {
  const url = `${API}${path}?${new URLSearchParams(params).toString()}`
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: auth.tabId },
    world: 'MAIN',
    // 與 FABI 網頁相同：不帶 Cookie（axios 預設）；若被拒再試一次帶 Cookie
    func: async (u, h) => {
      const tries = []
      for (const credentials of ['omit', 'include']) {
        try {
          const r = await fetch(u, { headers: h, credentials, cache: 'no-store' })
          const text = await r.text()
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
  })
  const { status, text, tries = [] } = res?.result || { status: 0, text: '' }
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
  for (const s of storeRows) {
    await sleep(400)
    const data = await fabiGet(auth, '/api/v3/reports/sale-summary/items', {
      company_uid: auth.company_uid, limit: 1000, start_date: start, end_date: end, store_open_at: 0, by_days: 1,
      list_store_uid: s.store_uid, list_source_id: '',
    })
    items[s.store_uid] = (data?.list_data_item_return || []).map(it => ({
      item_id: it.item_id, item_name: it.item_name, unit_name: it.unit_name, item_type_name: it.item_type_name, item_class_name: it.item_class_name,
      quantity_sold: it.quantity_sold, revenue_gross: it.revenue_gross, revenue_net: it.revenue_net, discount_amount: it.discount_amount,
      partner_marketing_amount: it.partner_marketing_amount, commission_amount: it.commission_amount, deduct_tax_amount: it.deduct_tax_amount,
    }))
  }
  return { date, stores: storeRows, items }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
