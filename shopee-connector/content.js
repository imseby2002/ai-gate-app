// AI-GATE 蝦皮連接器 — content script
// 注入 inject.js 攔截賣家中心頁面自己打的 webchat API 回應（唯讀，不改請求、不送表單）：
// 1) 暫存最近幾筆給「匯出樣本」校準用
// 2) 解析真正的對話清單（/webchat/api/v1.2/conversations），把「每個對話的最後一則」送回 AI-GATE 收件匣

const HOST_PLATFORM = {
  'seller.shopee.tw': 'shopee_tw', 'banhang.shopee.vn': 'shopee_vn', 'seller.shopee.vn': 'shopee_vn',
  'seller.shopee.co.id': 'shopee_id', 'seller.shopee.ph': 'shopee_ph', 'seller.shopee.com.my': 'shopee_my',
  'seller.shopee.co.th': 'shopee_th', 'seller.shopee.sg': 'shopee_sg', 'seller.shopee.com.br': 'shopee_br',
  'seller.shopee.com.mx': 'shopee_mx', 'seller.shopee.co.co': 'shopee_co',
}
const PLATFORM = HOST_PLATFORM[location.hostname] || 'shopee'

try {
  const s = document.createElement('script')
  s.src = chrome.runtime.getURL('inject.js')
  ;(document.head || document.documentElement).appendChild(s)
  s.onload = () => s.remove()
} catch (e) {}

const MAX_BUF = 30
const buffer = [] // { url, body, at }
const SECRET_PARAM = /token|secret|password|signature|session|auth/i
function mask(v) {
  if (v == null) return v
  if (typeof v === 'string') return v.replace(/\d{11,}/g, (m) => m.slice(0, 2) + '***' + m.slice(-2))
  if (Array.isArray(v)) return v.map(mask)
  if (typeof v === 'object') {
    const o = {}
    for (const k of Object.keys(v)) o[k] = SECRET_PARAM.test(k) ? '[masked]' : mask(v[k])
    return o
  }
  return v
}

// 把蝦皮 conversations 回應轉成 AI-GATE 收件匣格式（每個對話的最後一則）
function extractConversations(body) {
  if (!Array.isArray(body)) return []
  const out = []
  for (const c of body) {
    if (!c || c.id == null) continue
    const text = (c.latest_message_content && typeof c.latest_message_content.text === 'string') ? c.latest_message_content.text : ''
    const lastSender = c.latest_message_from_id === c.to_id ? 'GUEST' : 'HOST'
    out.push({
      reservationId: String(c.id), guestName: c.to_name || null, lastText: text,
      lastSender, lastAt: c.last_message_time || null,
      lastMessageId: c.latest_message_id != null ? String(c.latest_message_id) : null,
    })
  }
  return out
}

let flushTimer = null
let pendingConvs = null
function scheduleFlush(convs) {
  pendingConvs = convs
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    if (pendingConvs && pendingConvs.length) {
      chrome.runtime.sendMessage({ type: 'shopee_conversations', platform: PLATFORM, conversations: pendingConvs })
    }
    pendingConvs = null
  }, 3000)
}

window.addEventListener('message', (ev) => {
  const d = ev.data
  if (!d || d.__aigate !== 'aigate-capture') return
  const url = String(d.url || '')
  if (/\/webchat\/api\/v1\.2\/conversations(\?|$)/i.test(url)) {
    const convs = extractConversations(d.body)
    if (convs.length) scheduleFlush(convs)
  }
  if (!/\/webchat\//i.test(url)) return // 樣本校準：只留聊天室相關 API，其他（商品、報表等）不記
  buffer.push({ url: url.replace(/^https?:\/\/[^/]+/, ''), body: mask(d.body), at: Date.now() })
  while (buffer.length > MAX_BUF) buffer.shift()
})

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'get_net_capture') { reply({ ok: true, items: buffer.slice() }); return true }
})
