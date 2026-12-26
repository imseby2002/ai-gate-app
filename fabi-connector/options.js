const $ = (id) => document.getElementById(id)

async function refresh() {
  $('ver').textContent = `v${chrome.runtime.getManifest().version}`
  const s = await chrome.storage.local.get(['appUrl', 'key', 'lastStatus', 'lastStatusAt', 'lastOk', 'company_uid', 'tokenAt', 'ivtSeen', 'ivtSeenAt'])
  $('appUrl').value = s.appUrl || 'https://feelingtea.im-tourist.com'
  $('key').value = s.key || ''
  $('fabi').textContent = s.company_uid
    ? `FABI 已連結（最近一次取得登入狀態：${s.tokenAt ? new Date(s.tokenAt).toLocaleString() : '—'}）`
    : 'FABI 尚未偵測到登入：請在這個瀏覽器開 fabi.ipos.vn 登入一次'
  $('ivt').textContent = s.ivtSeen
    ? `IVT 已連結（最近一次取得登入狀態：${s.ivtSeenAt ? new Date(s.ivtSeenAt).toLocaleString() : '—'}）`
    : 'IVT 尚未偵測到登入：有使用 IVT 進銷存的話，請在這個瀏覽器開 ivt.ipos.vn 登入一次'
  const st = $('status')
  st.textContent = s.lastStatus ? `${new Date(s.lastStatusAt).toLocaleString()}\n${s.lastStatus}` : '尚未執行'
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

refresh()
