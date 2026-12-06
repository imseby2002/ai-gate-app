// 員工通訊綁定：員工在員工專區取得綁定碼，傳給公司官方帳號（LINE／Zalo／Telegram／WhatsApp）後，
// 客服 webhook 攔截並記下員工在該平台的收件 id；之後工作回報提醒等通知推播到這些帳號。
// 綁定經由客服 webhook 收到，所以推播也用客服（cs）模組的官方帳號，收件 id 才對得上。
import { randomInt } from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadChannelCredentials } from '@/lib/channels/resolve'
import { sendToCustomer } from '@/lib/cs/send'

type Admin = ReturnType<typeof createAdminClient>
export type Channel = 'line' | 'zalo' | 'telegram' | 'whatsapp'
export const CHANNELS: Channel[] = ['line', 'zalo', 'telegram', 'whatsapp']
export const CHANNEL_LABEL: Record<Channel, string> = { line: 'LINE', zalo: 'Zalo', telegram: 'Telegram', whatsapp: 'WhatsApp' }
const CODE_TTL_MS = 30 * 60_000

/** webhook 平台代號 → 通道 */
export function channelOf(platform: string): Channel | null {
  if (platform === 'line' || platform === 'line-oa') return 'line'
  if (platform === 'zalo' || platform === 'zalo-oa') return 'zalo'
  if (platform === 'telegram') return 'telegram'
  if (platform === 'whatsapp' || platform === 'whatsapp-biz' || platform === 'whatsapp-personal' || platform === 'whatsapp_personal') return 'whatsapp'
  return null
}

// 「NV123456」「NV 123456」「/start NV123456」（Telegram 深層連結）
const BIND_RE = /^\/?(?:start\s+)?NV[\s-]?(\d{6})$/i
// 群組綁定碼：「GR123456」「/bind GR123456」「/bind@bot GR123456」（Telegram 群組隱私模式只收指令）
const GROUP_RE = /^(?:\/bind(?:@\w+)?\s+)?GR[\s-]?(\d{6})$/i

/** 產生群組綁定碼（store＝只收該門市；null＝全部門市） */
export async function createGroupBindCode(admin: Admin, ownerId: string, store: string | null): Promise<{ code: string; expires_at: string }> {
  await admin.from('hr_group_bind_codes').delete().lt('expires_at', new Date().toISOString())
  for (let i = 0; i < 5; i++) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const expires_at = new Date(Date.now() + CODE_TTL_MS).toISOString()
    const { error } = await admin.from('hr_group_bind_codes').insert({ code, owner_id: ownerId, store, expires_at })
    if (!error) return { code, expires_at }
  }
  throw new Error('無法產生綁定碼')
}

async function tryGroupBind(ownerId: string, platform: string, chatId: string, code: string, title?: string): Promise<string> {
  const channel = channelOf(platform)!
  const admin = createAdminClient()
  const { data: row } = await admin.from('hr_group_bind_codes').select('code, store, expires_at').eq('code', code).eq('owner_id', ownerId).maybeSingle()
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return '❌ Mã không hợp lệ hoặc đã hết hạn.\n群組綁定碼無效或已過期，請到 Office 重新取得。'
  const { error } = await admin.from('hr_notify_groups').upsert({
    owner_id: ownerId, store: row.store ?? null, channel, platform, recipient_id: chatId,
    display_name: (title ?? '').slice(0, 100), created_at: new Date().toISOString(),
  }, { onConflict: 'owner_id,platform,recipient_id' })
  if (error) return `⚠️ ${error.message}`
  await admin.from('hr_group_bind_codes').delete().eq('code', row.code)
  const scope = row.store ? `（${row.store}）` : ''
  return `✅ Nhóm này sẽ nhận thông báo công việc${scope}.\n已綁定群組${scope}，之後工作通知會傳到這裡。`
}

/** 產生新的綁定碼（同員工舊碼作廢） */
export async function createBindCode(admin: Admin, ownerId: string, employeeId: string): Promise<{ code: string; expires_at: string }> {
  await admin.from('hr_channel_bind_codes').delete().eq('employee_id', employeeId)
  await admin.from('hr_channel_bind_codes').delete().lt('expires_at', new Date().toISOString())
  for (let i = 0; i < 5; i++) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const expires_at = new Date(Date.now() + CODE_TTL_MS).toISOString()
    const { error } = await admin.from('hr_channel_bind_codes').insert({ code, owner_id: ownerId, employee_id: employeeId, expires_at })
    if (!error) return { code, expires_at }
  }
  throw new Error('無法產生綁定碼')
}

/**
 * webhook 收到文字時先呼叫：是綁定碼就完成綁定並回傳要回覆的文字；不是綁定碼回傳 null（照原流程處理）。
 * ownerId＝webhook 網址上的帳號（公司 owner），只認該公司發出的綁定碼。
 */
export async function tryEmployeeBind(ownerId: string, platform: string, fromId: string, text: string, displayName?: string, groupId?: string): Promise<string | null> {
  const g = GROUP_RE.exec(text.trim())
  if (g && channelOf(platform) && (groupId || fromId)) return tryGroupBind(ownerId, platform, groupId || fromId, g[1], displayName)
  const m = BIND_RE.exec(text.trim())
  const channel = channelOf(platform)
  if (!m || !channel || !fromId) return null
  const admin = createAdminClient()
  const { data: row } = await admin.from('hr_channel_bind_codes').select('code, employee_id, expires_at')
    .eq('code', m[1]).eq('owner_id', ownerId).maybeSingle()
  if (!row || new Date(row.expires_at).getTime() < Date.now()) {
    return '❌ Mã liên kết không hợp lệ hoặc đã hết hạn, vui lòng lấy mã mới trong cổng nhân viên.\n綁定碼無效或已過期，請到員工專區重新取得。'
  }
  const { data: emp } = await admin.from('hr_employees').select('id, name').eq('id', row.employee_id).eq('owner_id', ownerId).maybeSingle()
  if (!emp) return null
  // 同一個平台帳號只能綁一位員工：先移除它在其他員工的綁定
  await admin.from('hr_employee_channels').delete().eq('owner_id', ownerId).eq('platform', platform).eq('recipient_id', fromId)
  const { error } = await admin.from('hr_employee_channels').upsert({
    owner_id: ownerId, employee_id: emp.id, channel, platform, recipient_id: fromId,
    display_name: (displayName ?? '').slice(0, 100), created_at: new Date().toISOString(),
  }, { onConflict: 'employee_id,channel' })
  if (error) return `⚠️ ${error.message}`
  await admin.from('hr_channel_bind_codes').delete().eq('code', row.code)
  return `✅ ${emp.name ?? ''} — Đã liên kết ${CHANNEL_LABEL[channel]}, bạn sẽ nhận nhắc nhở công việc tại đây.\n已綁定 ${CHANNEL_LABEL[channel]}，之後工作提醒會傳到這裡。`
}

/** 公司客服官方帳號中可供綁定的通道與加好友／開啟對話連結（best-effort） */
export async function availableChannels(ownerId: string, code?: string): Promise<{ channel: Channel; link: string; name?: string }[]> {
  const msg = code ? `NV${code}` : ''
  const get = (p: string) => loadChannelCredentials(ownerId, p, 'cs').catch(() => ({} as Record<string, string>))
  const timeout = () => AbortSignal.timeout(3000)
  const [line, zalo, tg, wa] = await Promise.all([get('line'), get('zalo'), get('telegram'), get('whatsapp')])
  const out: { channel: Channel; link: string; name?: string }[] = []

  if (line.line_channel_access_token) {
    let link = '', name = ''
    try {
      const r = await fetch('https://api.line.me/v2/bot/info', { headers: { Authorization: `Bearer ${line.line_channel_access_token}` }, signal: timeout() })
      const info = r.ok ? await r.json() : {}
      const basicId = String(info.basicId ?? '')
      name = [info.displayName, basicId].filter(Boolean).join(' ')
      if (basicId) link = `https://line.me/R/oaMessage/${encodeURIComponent(basicId)}/${msg ? `?${encodeURIComponent(msg)}` : ''}`
    } catch { /* ignore */ }
    out.push({ channel: 'line', link, name })
  }
  if (zalo.zalo_oa_access_token) {
    const oaId = zalo.zalo_oa_id ?? ''
    out.push({ channel: 'zalo', link: oaId ? `https://zalo.me/${encodeURIComponent(oaId)}` : '' })
  }
  if (tg.telegram_bot_token) {
    let link = '', name = ''
    try {
      const r = await fetch(`https://api.telegram.org/bot${tg.telegram_bot_token}/getMe`, { signal: timeout() })
      const username = r.ok ? String((await r.json())?.result?.username ?? '') : ''
      if (username) { link = `https://t.me/${username}${msg ? `?start=${msg}` : ''}`; name = `@${username}` }
    } catch { /* ignore */ }
    out.push({ channel: 'telegram', link, name })
  }
  if (wa.whatsapp_access_token && wa.whatsapp_phone_number_id) {
    let link = ''
    try {
      const r = await fetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(wa.whatsapp_phone_number_id)}?fields=display_phone_number`, {
        headers: { Authorization: `Bearer ${wa.whatsapp_access_token}` }, signal: timeout(),
      })
      const phone = r.ok ? String((await r.json()).display_phone_number ?? '').replace(/\D/g, '') : ''
      if (phone) link = `https://wa.me/${phone}${msg ? `?text=${encodeURIComponent(msg)}` : ''}`
    } catch { /* ignore */ }
    out.push({ channel: 'whatsapp', link })
  } else if (process.env.WHATSAPP_BRIDGE_URL) {
    out.push({ channel: 'whatsapp', link: '' })
  }
  return out
}

/** 推播文字給員工已綁定的所有通道；回傳成功送達的通道 */
export async function sendToEmployee(admin: Admin, ownerId: string, employeeId: string, text: string): Promise<Channel[]> {
  const { data } = await admin.from('hr_employee_channels').select('channel, platform, recipient_id')
    .eq('owner_id', ownerId).eq('employee_id', employeeId)
  const sent: Channel[] = []
  for (const c of data ?? []) {
    const r = await sendToCustomer(ownerId, c.platform, c.recipient_id, text, { module: 'cs' }).catch(() => ({ ok: false }))
    if (r.ok) sent.push(c.channel as Channel)
  }
  return sent
}

/** 推播到主管群組：store＝該門市的群組；null＝設為「全部門市」的群組 */
export async function sendToGroups(admin: Admin, ownerId: string, store: string | null, text: string): Promise<number> {
  const { data } = await admin.from('hr_notify_groups').select('platform, recipient_id, store').eq('owner_id', ownerId)
  let n = 0
  for (const g of data ?? []) {
    if ((g.store ?? null) !== store) continue
    const r = await sendToCustomer(ownerId, g.platform, g.recipient_id, text, { module: 'cs' }).catch(() => ({ ok: false }))
    if (r.ok) n++
  }
  return n
}
