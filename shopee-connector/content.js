// AI-GATE 蝦皮連接器 — content script（擷取階段）
// 注入 inject.js 攔截賣家中心頁面自己打的 webchat API 回應（唯讀，不改請求、不送表單），
// 暫存最近幾筆，供「匯出樣本」一起送到 AI-GATE，用來校準真正的聊天室擷取。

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

window.addEventListener('message', (ev) => {
  const d = ev.data
  if (!d || d.__aigate !== 'aigate-capture') return
  if (!/\/webchat\//i.test(String(d.url || ''))) return // 只留聊天室相關 API，其他（商品、報表等）不記
  buffer.push({ url: String(d.url || '').replace(/^https?:\/\/[^/]+/, ''), body: mask(d.body), at: Date.now() })
  while (buffer.length > MAX_BUF) buffer.shift()
})

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'get_net_capture') { reply({ ok: true, items: buffer.slice() }); return true }
})
