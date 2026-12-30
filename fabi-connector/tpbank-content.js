// TPBank Biz（試做）：tpbank-inject.js 由 manifest 以 MAIN world 在頁面載入前注入（不受網頁 CSP 阻擋），
// 這裡接收它記下的網銀自己發出的 API 請求與回應（只讀）。
// 目前只提供「匯出樣本」給開發者分析：帳號等長數字遮罩、權杖類欄位移除、標頭只留名稱。
const buf = []
let hookReady = false
window.addEventListener('message', (ev) => {
  const d = ev.data
  if (!d || d.__aigate_tpb !== 'aigate-tpb') return
  if (d.ready) { hookReady = true; return }
  buf.push({ at: new Date().toISOString(), page: location.pathname + location.hash, kind: d.kind, method: d.method, url: d.url, headerNames: d.headerNames, reqBody: d.reqBody, status: d.status, resBody: d.resBody })
  while (buf.length > 80) buf.shift()
})

const SECRET_KEY = /token|password|passwd|otp|secret|session|authorization|cookie|signature|pin/i
const maskStr = (s) => String(s).replace(/\d{10,}/g, (m) => m.slice(0, 2) + '***' + m.slice(-2))
function clean(v, key = '') {
  if (SECRET_KEY.test(key)) return '***'
  if (Array.isArray(v)) return v.map((x) => clean(x))
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = clean(v[k], k); return o }
  if (typeof v === 'string') return maskStr(v)
  return v
}
const parse = (t) => { try { return JSON.parse(t) } catch (e) { return t ? maskStr(String(t).slice(0, 2000)) : '' } }

function dump() {
  const items = buf.map((b) => ({
    at: b.at, page: maskStr(b.page), kind: b.kind, method: b.method, url: maskStr(b.url.replace(/^https:\/\/biz\.tpb\.vn/, '')),
    headerNames: b.headerNames, status: b.status, request: clean(parse(b.reqBody)), response: clean(parse(b.resBody)),
  }))
  return { ok: true, frame: maskStr(location.href), top: window === window.top, hookReady, count: items.length, items }
}
// 給擴充套件視窗用 chrome.scripting.executeScript（allFrames）讀取各個框架的記錄
globalThis.__aigateTpbDump = dump
chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg?.type !== 'tpb_export') return
  reply(dump())
  return true
})
