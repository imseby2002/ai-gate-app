// 手機中繼：使用者自己的 Android 手機（常開）裝 AI-GATE 手機中繼 App，用手機上的「個人 LINE」把通知自動發到指定聊天室／群組。
// 例：喬民宿的賞鯨報名要發到船公司的 LINE 群組，用自己的個人 LINE 發，不吃任何官方帳號的訊息額度。
// 伺服器只負責排隊；手機定時來領工作、發送後回報結果。token 與配對碼只存 SHA-256 雜湊。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sha256 } from '@/lib/connector/auth'

export const MAX_JOB_ATTEMPTS = 3
export const STALE_SENDING_MINUTES = 10

export interface PhoneRelayDevice { deviceId: string; ownerId: string }

/** 驗證手機 Bearer token，順便更新最後上線時間 */
export async function requirePhoneDevice(req: NextRequest): Promise<{ device: PhoneRelayDevice; res?: never } | { device?: never; res: NextResponse }> {
  const header = req.headers.get('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) return { res: NextResponse.json({ error: '缺少裝置 token' }, { status: 401 }) }
  const admin = createAdminClient()
  const { data: dev } = await admin.from('phone_relay_devices')
    .select('id, owner_id, revoked_at').eq('token_hash', sha256(token)).maybeSingle()
  if (!dev || dev.revoked_at) return { res: NextResponse.json({ error: '裝置未配對或已移除，請重新配對' }, { status: 401 }) }
  await admin.from('phone_relay_devices').update({ last_seen_at: new Date().toISOString() }).eq('id', dev.id)
  return { device: { deviceId: dev.id, ownerId: dev.owner_id } }
}

/** 排一則要由手機發送的訊息。deviceId 空白＝這個帳號第一支已配對、未移除的手機 */
export async function enqueuePhoneRelay(
  ownerId: string, opts: { deviceId?: string | null; chatName: string; text: string; source?: string; app?: string },
): Promise<{ ok: boolean; error?: string }> {
  const chatName = opts.chatName.trim()
  if (!chatName) return { ok: false, error: '尚未設定要發送的聊天室名稱' }
  const admin = createAdminClient()
  let deviceId = opts.deviceId?.trim() || ''
  if (deviceId) {
    const { data } = await admin.from('phone_relay_devices').select('id')
      .eq('id', deviceId).eq('owner_id', ownerId).is('revoked_at', null).not('paired_at', 'is', null).maybeSingle()
    if (!data) return { ok: false, error: '指定的手機不存在或已移除' }
  } else {
    const { data } = await admin.from('phone_relay_devices').select('id')
      .eq('owner_id', ownerId).is('revoked_at', null).not('paired_at', 'is', null)
      .order('created_at').limit(1).maybeSingle()
    if (!data) return { ok: false, error: '尚未配對手機中繼裝置' }
    deviceId = data.id
  }
  const { error } = await admin.from('phone_relay_jobs').insert({
    owner_id: ownerId, device_id: deviceId, app: opts.app || 'line',
    chat_name: chatName, text: opts.text.slice(0, 4500), source: (opts.source ?? '').slice(0, 200),
  })
  return error ? { ok: false, error: error.message } : { ok: true }
}
