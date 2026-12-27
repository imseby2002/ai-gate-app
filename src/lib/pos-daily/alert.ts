// 連接器登入失敗通知：透過 LINE 手機中繼（phone_relay_jobs）發給使用者指定的聊天室，同一種通知 6 小時內只發一次
import { createAdminClient } from '@/lib/supabase/admin'
import { enqueuePhoneRelay } from '@/lib/phone-relay'

type Admin = ReturnType<typeof createAdminClient>
export type ConnectorAlertKind = 'fabi_login' | 'ivt_login' | 'test'

const THROTTLE_MS = 6 * 3600_000
const TITLE: Record<ConnectorAlertKind, string> = {
  fabi_login: 'FABI 登入已過期',
  ivt_login: 'IVT 登入已過期',
  test: '測試通知',
}
const HOW: Record<ConnectorAlertKind, string> = {
  fabi_login: '請在裝連接器的那台電腦、同一個瀏覽器開 fabi.ipos.vn 重新登入一次，連接器會在一小時內自動補抓。',
  ivt_login: '請在裝連接器的那台電腦、同一個瀏覽器開 ivt.ipos.vn 重新登入一次，連接器會在一小時內自動補抓。',
  test: '收到這則訊息表示連接器的 LINE 通知設定正確。',
}

export async function sendConnectorAlert(admin: Admin, ownerId: string, kind: ConnectorAlertKind, detail = '', opts: { force?: boolean } = {}) {
  const { data: s } = await admin.from('pos_connector_settings').select('alert_enabled, alert_chat, alert_device_id, last_alerts').eq('owner_id', ownerId).maybeSingle()
  if (!s || !s.alert_enabled || !s.alert_chat) return { ok: false, skipped: '尚未設定 LINE 通知' }
  const last = (s.last_alerts ?? {}) as Record<string, string>
  if (!opts.force && last[kind] && Date.now() - Date.parse(last[kind]) < THROTTLE_MS) return { ok: false, skipped: '6 小時內已通知過' }
  const text = `【AI-GATE 連接器】${TITLE[kind]}\n${HOW[kind]}${detail ? `\n（原因：${detail.slice(0, 300)}）` : ''}`
  const r = await enqueuePhoneRelay(ownerId, { deviceId: s.alert_device_id, chatName: s.alert_chat, text, source: `連接器：${TITLE[kind]}` })
  if (r.ok) {
    await admin.from('pos_connector_settings').update({ last_alerts: { ...last, [kind]: new Date().toISOString() } }).eq('owner_id', ownerId)
  }
  return r
}
