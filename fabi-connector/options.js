const $ = (id) => document.getElementById(id)

async function refresh() {
  $('ver').textContent = `v${chrome.runtime.getManifest().version}`
  const s = await chrome.storage.local.get(['appUrl', 'key', 'lastStatus', 'lastStatusAt', 'lastOk', 'company_uid', 'tokenAt', 'ivtSeen', 'ivtSeenAt', 'backfill', 'tpbStatus', 'tpbLastSyncAt'])
  $('appUrl').value = s.appUrl || 'https://feelingtea.im-tourist.com'
  $('key').value = s.key || ''
  $('fabi').textContent = s.company_uid
    ? `FABI 已連結（最近一次取得登入狀態：${s.tokenAt ? new Date(s.tokenAt).toLocaleString() : '—'}）`
    : 'FABI 尚未偵測到登入：請在這個瀏覽器開 fabi.ipos.vn 登入一次'
  $('ivt').textContent = s.ivtSeen
    ? `IVT 已連結（最近一次取得登入狀態：${s.ivtSeenAt ? new Date(s.ivtSeenAt).toLocaleString() : '—'}）`
    : 'IVT 尚未偵測到登入：有使用 IVT 進銷存的話，請在這個瀏覽器開 ivt.ipos.vn 登入一次'
  $('tpb').textContent = s.tpbStatus
    ? `${new Date(s.tpbStatus.at).toLocaleString()}　${s.tpbStatus.text}${s.tpbLastSyncAt ? `（上次完成：${new Date(s.tpbLastSyncAt).toLocaleString()}）` : ''}`
    : 'TPBank 尚未同步'
  $('bfInfo').textContent = s.backfill?.dates?.length
    ? `補抓進行中：剩 ${s.backfill.dates.length}/${s.backfill.total} 天（下一天 ${s.backfill.dates[0]}）`
    : '選擇要補抓的日期（越南時間），會一天一天抓，已有的資料會被覆蓋更新。'
  const st = $('status')
  const stale = s.lastStatus && /執行中/.test(s.lastStatus) && Date.now() - (s.lastStatusAt || 0) > 6 * 60_000
  st.textContent = s.lastStatus
    ? `${new Date(s.lastStatusAt).toLocaleString()}\n${s.lastStatus}${stale ? `\n\n⚠ 已 ${Math.round((Date.now() - s.lastStatusAt) / 60000)} 分鐘沒有進度，可能已中斷：請按「立即執行」重新開始（排隊中的補抓會接著做）` : ''}`
    : '尚未執行'
  st.className = 'status ' + (s.lastStatus ? (s.lastOk ? 'ok' : 'bad') : '')
}

$('save').onclick = async () => {
  const appUrl = $('appUrl').value.trim().replace(/\/+$/, '')
  const key = $('key').value.trim()
  if (!/^https:\/\/[a-z0-9.-]+\.im-tourist\.com$/i.test(appUrl)) { alert('系統網址需為 https://xxx.im-tourist.com'); return }
  if (!key.startsWith('posk_')) { alert('金鑰格式不對，應以 posk_ 開頭'); return }
  await chrome.storage.local.set({ appUrl, key })
  alert('已儲存')
  refresh()
}

$('run').onclick = async () => {
  $('status').textContent = '執行中…（會在背景開 FABI／IVT 分頁，完成後自動關閉；IVT 每天約需 1～2 分鐘）'
  await chrome.runtime.sendMessage({ type: 'run' })
  refresh()
}

$('tpbSync').onclick = async () => {
  $('tpb').textContent = 'TPBank 同步中…（第一次約抓 90 天，需要幾分鐘）'
  const t = setInterval(refresh, 3000)
  const r = await chrome.runtime.sendMessage({ type: 'tpb_sync' }).catch((e) => ({ ok: false, message: String(e) }))
  clearInterval(t)
  if (r?.message) alert(r.message)
  refresh()
}

$('bfRun').onclick = async () => {
  const from = $('bfFrom').value, to = $('bfTo').value
  if (!from || !to) { alert('請選擇開始與結束日期'); return }
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1
  if (days > 0 && !confirm(`要補抓 ${from} ～ ${to}，共 ${days} 天嗎？\n期間請不要關閉瀏覽器；中途關閉會在下次開啟後接著抓。`)) return
  $('status').textContent = '補抓開始…可以關閉這個視窗，進度會顯示在這裡'
  chrome.runtime.sendMessage({ type: 'backfill', from, to, fabi: $('bfFabi').checked, ivt: $('bfIvt').checked }).then(r => {
    if (r && !r.ok && r.message) alert(r.message)
    refresh()
  })
  setTimeout(refresh, 1500)
}

// 匯出樣本：向各個支援的網站分頁要記錄到的請求（之後新增網站，在 SAMPLE_SOURCES 加一行）
const SAMPLE_SOURCES = [
  { name: 'TPBank Biz', url: 'https://biz.tpb.vn/*', weblog: 'tpb_weblog', probe: 'tpb_probe' },
  { name: 'FABI', url: 'https://fabi.ipos.vn/*', weblog: 'fabi_weblog', probe: 'fabi_probe', noFrames: true },
]
$('sampleExport').onclick = async () => {
  const out = []
  const notes = []
  for (const src of SAMPLE_SOURCES) {
    const tabs = await chrome.tabs.query({ url: src.url })
    const frames = []
    for (const t of src.noFrames ? [] : tabs) {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        func: () => (globalThis.__aigateTpbDump ? globalThis.__aigateTpbDump() : { ok: false, frame: location.href, missing: true }),
      }).catch((e) => [{ result: { ok: false, error: String(e).slice(0, 200) } }])
      for (const r of res || []) frames.push(r.result || {})
    }
    const items = frames.flatMap((f) => f.items || [])
    const web = src.weblog ? ((await chrome.runtime.sendMessage({ type: src.weblog }).catch(() => null))?.items || []) : []
    const probe = src.probe ? await chrome.runtime.sendMessage({ type: src.probe }).catch((e) => ({ ok: false, error: String(e) })) : null
    const diag = frames.map((f) => ({ frame: f.frame, top: f.top, hookReady: f.hookReady, count: f.count, missing: f.missing, error: f.error }))
    if (!tabs.length) notes.push(`${src.name}：沒有開啟的分頁`)
    else if (!items.length && !web.length) notes.push(`${src.name}：還沒記錄到資料請求（請把要串接的頁面點開一次）`)
    else notes.push(`${src.name}：頁面記錄 ${items.length} 筆、網路記錄 ${web.length} 筆`)
    if (src.probe && !probe) notes.push(`${src.name} 查詢：背景程式沒有回應（請到 edge://extensions 重新載入連接器後再試）`)
    if (probe) notes.push(probe.ok ? `${src.name} 查詢：${probe.results.map(r => `${r.key} ${r.skip ? '略過' : r.status || r.error}`).join('、')}` : `${src.name} 查詢失敗：${probe.error}`)
    if (items.length || web.length || frames.length || probe) out.push({ source: src.name, count: items.length, items, probe, webRequests: web, frames: diag })
  }
  if (!out.some((o) => o.items.length || o.webRequests.length)) { alert(`沒有可匯出的樣本\n${notes.join('\n')}`); if (!out.length) return }
  const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), version: chrome.runtime.getManifest().version, sources: out }, null, 1)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `aigate-sample-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  alert(`已下載樣本\n${notes.join('\n')}`)
}

setInterval(refresh, 5000)
refresh()
