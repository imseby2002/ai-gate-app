// AI-GATE 蝦皮連接器（瀏覽器擴充套件）— 第一版：只做「擷取樣本」
// 不登入、不存帳密：沿用你在這個瀏覽器自己登入蝦皮賣家中心的狀態。
// 目的：先看清楚賣家中心聊天室實際怎麼發請求／怎麼排版，校準好之後才寫真正的聊天室擷取。
// 這一版不會讀取或送出任何聊天訊息內容，只記「往哪個網址、用什麼方法、帶哪些參數」（參數中長數字與權杖類一律遮罩）。

const SELLER_HOSTS = [
  'seller.shopee.tw', 'banhang.shopee.vn', 'seller.shopee.vn', 'seller.shopee.co.id',
  'seller.shopee.ph', 'seller.shopee.com.my', 'seller.shopee.co.th', 'seller.shopee.sg',
  'seller.shopee.com.br', 'seller.shopee.com.mx', 'seller.shopee.com.co',
]
const SELLER_URL_PATTERNS = SELLER_HOSTS.map(h => `https://${h}/*`)

async function cfg() {
  const s = await chrome.storage.local.get(['appUrl', 'token'])
  return { appUrl: s.appUrl || '', token: s.token || '' }
}

// ── 被動記錄賣家中心自己發出的 XHR／fetch 請求（不含 Cookie、不含任何回應內容）──
const SECRET_PARAM = /token|secret|password|signature|session|auth/i
const mask = (v) => String(v).replace(/eyJ[A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+/g, '[token]').replace(/\d{8,}/g, (m) => m.slice(0, 2) + '***' + m.slice(-2))
const weblog = []
function logReq(d) {
  try {
    const u = new URL(d.url)
    if (d.method === 'OPTIONS') return
    const params = {}
    for (const [k, v] of u.searchParams) params[k] = SECRET_PARAM.test(k) ? '[masked]' : mask(v)
    let bodyPreview = ''
    try {
      const raw = d.requestBody?.raw?.[0]?.bytes
      if (raw) bodyPreview = mask(new TextDecoder().decode(raw).slice(0, 500))
      else if (d.requestBody?.formData) bodyPreview = mask(JSON.stringify(d.requestBody.formData).slice(0, 500))
    } catch (e) {}
    weblog.push({ at: new Date().toISOString(), method: d.method, host: u.host, path: u.pathname, params, body: bodyPreview, type: d.type })
    while (weblog.length > 250) weblog.shift()
    chrome.storage.session.set({ shopeeWeblog: weblog }).catch(() => {})
  } catch (e) {}
}
chrome.webRequest.onBeforeRequest.addListener(logReq, { urls: SELLER_URL_PATTERNS }, ['requestBody'])

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === 'get_weblog') {
    chrome.storage.session.get('shopeeWeblog').then(({ shopeeWeblog }) => reply({ ok: true, items: weblog.length ? weblog.slice() : (shopeeWeblog || []) }))
    return true
  }
  if (msg?.type === 'clear_weblog') {
    weblog.length = 0
    chrome.storage.session.set({ shopeeWeblog: [] }).then(() => reply({ ok: true }))
    return true
  }
  if (msg?.type === 'export_sample') {
    exportSample().then(reply).catch(e => reply({ ok: false, error: String(e?.message || e) }))
    return true
  }
  if (msg?.type === 'shopee_conversations') {
    ingestConversations(msg.platform, msg.conversations).catch(() => {})
  }
})

// 被動收到對話清單（頁面自己輪詢 /webchat/api/v1.2/conversations 時才會有），轉送到 AI-GATE 收件匣
async function ingestConversations(platform, conversations) {
  const { appUrl, token } = await cfg()
  if (!appUrl || !token || !Array.isArray(conversations) || !conversations.length) return
  const base = appUrl.replace(/\/+$/, '')
  await fetch(`${base}/api/connector/shopee/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ platform, conversations }),
  }).catch(() => {})
}

// 擷取目前分頁的聊天室畫面文字（最佳努力：選不到就回傳空白，不影響網路樣本）＋網路樣本，一起送到 AI-GATE
async function exportSample() {
  const { appUrl, token } = await cfg()
  if (!appUrl || !token) return { ok: false, error: '尚未設定系統網址與配對（點擴充套件圖示設定）' }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true, url: SELLER_URL_PATTERNS })
  let dom = null, netCapture = []
  if (tab?.id != null) {
    try { [{ result: dom }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: domSnapshot }) } catch (e) { dom = { error: String(e) } }
    try { const r = await chrome.tabs.sendMessage(tab.id, { type: 'get_net_capture' }); netCapture = r?.items || [] } catch (e) {}
  }
  const { shopeeWeblog } = await chrome.storage.session.get('shopeeWeblog')
  const requests = weblog.length ? weblog.slice() : (shopeeWeblog || [])
  const sample = { capturedAt: new Date().toISOString(), pageUrl: tab?.url || null, dom, requests, netCapture }
  const base = appUrl.replace(/\/+$/, '')
  try {
    const res = await fetch(`${base}/api/connector/shopee/sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(sample),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) return { ok: false, error: data.error || `HTTP ${res.status}`, sample }
    return { ok: true, sample, uploaded: true }
  } catch (e) {
    return { ok: false, error: String(e), sample }
  }
}

// 在頁面本身執行（不是背景程式）：抓目前畫面上看起來像聊天室的文字，遮罩長數字，只抓結構與片段文字供校準版面
function domSnapshot() {
  const mask = (s) => String(s).replace(/\d{8,}/g, (m) => m.slice(0, 2) + '***' + m.slice(-2))
  const KEY = /chat|message|msg|conversation|im-/i
  const nodes = Array.from(document.querySelectorAll('[class*="chat" i], [class*="message" i], [class*="conversation" i], [id*="chat" i]'))
    .filter(el => KEY.test(el.className || el.id || ''))
    .slice(0, 40)
  const items = nodes.map(el => ({
    tag: el.tagName.toLowerCase(),
    class: String(el.className || '').slice(0, 160),
    id: String(el.id || '').slice(0, 80),
    textSample: mask((el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200)),
  }))

  // 校準「模擬打字＋按送出」用：抓輸入框（textarea / contenteditable）與看起來像送出鍵的按鈕
  const inputCandidates = Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).slice(0, 10).map(el => ({
    tag: el.tagName.toLowerCase(),
    class: String(el.className || '').slice(0, 160),
    id: String(el.id || '').slice(0, 80),
    placeholder: String(el.getAttribute('placeholder') || '').slice(0, 80),
    ariaLabel: String(el.getAttribute('aria-label') || '').slice(0, 80),
  }))
  const buttonCandidates = Array.from(document.querySelectorAll('button'))
    .filter(el => /送出|傳送|send/i.test(el.textContent || '') || /send/i.test(el.className || ''))
    .slice(0, 10).map(el => ({
      tag: el.tagName.toLowerCase(),
      class: String(el.className || '').slice(0, 160),
      text: String(el.textContent || '').trim().slice(0, 40),
      disabled: !!el.disabled,
    }))

  // 找不到明顯的送出鍵文字時：抓輸入框往上兩層容器內，所有看起來可點擊的元素（button/role=button/svg/i），當作候選
  let nearInput = []
  const firstInput = document.querySelector('textarea, [contenteditable="true"]')
  if (firstInput) {
    let container = firstInput.parentElement
    for (let i = 0; i < 2 && container?.parentElement; i++) container = container.parentElement
    if (container) {
      nearInput = Array.from(container.querySelectorAll('button, [role="button"], svg, i[class]'))
        .slice(0, 20).map(el => ({
          tag: el.tagName.toLowerCase(),
          class: String(el.className?.baseVal ?? el.className ?? '').slice(0, 160),
          ariaLabel: String(el.getAttribute('aria-label') || '').slice(0, 80),
          text: String(el.textContent || '').trim().slice(0, 40),
        }))
    }
  }

  // 校準「自動切換對話」用：找左側對話清單的重複列結構（同一個父層底下一堆同標籤的子元素，
  // 不要求 class 完全相同——虛擬捲動清單常常每列多一個狀態 class）
  const listRows = []
  for (const parent of document.querySelectorAll('*')) {
    const children = Array.from(parent.children)
    if (children.length < 6) continue
    const tag = children[0].tagName
    if (!children.every(c => c.tagName === tag)) continue
    const totalText = children.reduce((s, c) => s + (c.textContent || '').trim().length, 0)
    if (totalText < 30) continue
    listRows.push({
      parentTag: parent.tagName.toLowerCase(),
      parentClass: String(parent.className || '').slice(0, 120),
      childTag: tag.toLowerCase(),
      childClass0: String(children[0].className || '').slice(0, 140),
      childClass1: String(children[1].className || '').slice(0, 140),
      count: children.length,
      sample0: mask((children[0].textContent || '').replace(/\s+/g, ' ').trim().slice(0, 150)),
      sample1: mask((children[1].textContent || '').replace(/\s+/g, ' ').trim().slice(0, 150)),
    })
  }
  listRows.sort((a, b) => b.count - a.count)

  return { title: document.title, matched: items.length, items, inputCandidates, buttonCandidates, nearInput, listRows: listRows.slice(0, 15) }
}
