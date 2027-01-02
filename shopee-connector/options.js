const $ = id => document.getElementById(id)
const statusEl = $('status')
function setStatus(msg, cls) { statusEl.textContent = msg; statusEl.className = 'status ' + (cls || '') }

async function load() {
  const s = await chrome.storage.local.get(['appUrl', 'token'])
  $('appUrl').value = s.appUrl || ''
  setStatus(s.token ? '已配對 ✓' : '尚未配對', s.token ? 'ok' : '')
}

$('pair').onclick = async () => {
  const appUrl = $('appUrl').value.trim()
  const code = $('pairCode').value.trim()
  if (!appUrl) return setStatus('請先填系統網址', 'bad')
  if (!code) return setStatus('請輸入配對碼', 'bad')
  setStatus('配對中…')
  try {
    const res = await fetch(`${appUrl.replace(/\/$/, '')}/api/connector/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, device_name: '蝦皮連接器' }),
    })
    const data = await res.json()
    if (!res.ok || !data.token) return setStatus('配對失敗：' + (data.error || res.status), 'bad')
    await chrome.storage.local.set({ appUrl, token: data.token })
    setStatus('配對成功 ✓', 'ok')
  } catch (e) {
    setStatus('配對失敗：' + e, 'bad')
  }
}

$('export').onclick = async () => {
  setStatus('擷取中…')
  const r = await chrome.runtime.sendMessage({ type: 'export_sample' })
  if (!r) return setStatus('沒有回應', 'bad')
  const blob = new Blob([JSON.stringify(r.sample || {}, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = `shopee-sample-${Date.now()}.json`
  a.click(); URL.revokeObjectURL(url)
  if (r.ok) setStatus(`已匯出並送到 AI-GATE（請求 ${r.sample?.requests?.length ?? 0} 筆、回應樣本 ${r.sample?.netCapture?.length ?? 0} 筆，聊天室元素 ${r.sample?.dom?.matched ?? 0} 個），也下載了一份本機備份`, 'ok')
  else setStatus(`送到 AI-GATE 失敗：${r.error || '未知錯誤'}（已下載本機備份，請自行回報）`, 'bad')
}

$('testSend').onclick = async () => {
  const text = $('testText').value.trim()
  if (!text) return setStatus('請輸入要送出的文字', 'bad')
  setStatus('送出中…')
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    const r = await chrome.tabs.sendMessage(tab.id, { type: 'send_text', text })
    if (r?.ok) setStatus('已送出 ✓', 'ok')
    else setStatus('送出失敗：' + (r?.error || '未知錯誤'), 'bad')
  } catch (e) {
    setStatus('送出失敗：' + e, 'bad')
  }
}

$('clear').onclick = async () => {
  await chrome.runtime.sendMessage({ type: 'clear_weblog' })
  setStatus('已清空', 'ok')
}

load()
