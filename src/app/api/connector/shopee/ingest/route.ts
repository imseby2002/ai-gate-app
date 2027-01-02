// POST /api/connector/shopee/ingest — 蝦皮連接器：把賣家中心聊天室「每個對話的最後一則」
// 鏡射進統一客服收件匣（cs_customers/cs_messages，industry='ecommerce'），純讀取、不擬稿、不自動回覆。
// 以裝置 Bearer token 驗證。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'

type Admin = ReturnType<typeof createAdminClient>

interface InConv {
  reservationId?: string; guestName?: string; lastText?: string
  lastSender?: string; lastAt?: string; lastMessageId?: string
}

export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res || !auth.device) return auth.res ?? NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const platform: string = typeof body?.platform === 'string' && body.platform ? body.platform : 'shopee'
  const conversations: InConv[] = Array.isArray(body?.conversations) ? body.conversations.slice(0, 300) : []
  if (!conversations.length) return NextResponse.json({ error: '沒有對話' }, { status: 400 })

  const admin = createAdminClient()
  let stored = 0
  const errors: string[] = []
  for (const c of conversations) {
    if (!c?.reservationId || !c?.lastMessageId) continue
    try { if (await mirrorConversation(admin, userId, platform, c)) stored++ }
    catch (e) { errors.push(`${c.reservationId}: ${String(e)}`) }
  }
  return NextResponse.json({ ok: true, stored, errors })
}

// 把一個「對話的最後一則」鏡射到收件匣；去重以 platform_msg_id，last_message_at 只前進不後退。
async function mirrorConversation(admin: Admin, userId: string, platform: string, c: InConv): Promise<boolean> {
  const fromId = String(c.reservationId)
  const industry = 'ecommerce'
  const msgId = String(c.lastMessageId)
  const createdAt = c.lastAt || null
  const isGuest = String(c.lastSender || '').toUpperCase() === 'GUEST'
  const text = String(c.lastText || '').trim()

  const { data: ex } = await admin.from('cs_messages').select('id')
    .eq('user_id', userId).eq('platform', platform).eq('from_id', fromId).eq('platform_msg_id', msgId).maybeSingle()
  let inserted = false
  if (!ex) {
    const row = isGuest
      ? { message: text || '（訊息）', reply: null as string | null, intent: 'shopee-in' }
      : { message: '', reply: text || '（已回覆）', intent: 'agent' }
    const { error } = await admin.from('cs_messages').insert({
      user_id: userId, industry, platform, from_id: fromId, from_name: c.guestName || null,
      platform_msg_id: msgId, created_at: createdAt || new Date().toISOString(), ...row,
    })
    if (!error) inserted = true
  }

  const { data: cust } = await admin.from('cs_customers').select('id, message_count, name, last_message_at')
    .eq('user_id', userId).eq('platform', platform).eq('from_id', fromId).eq('industry', industry).maybeSingle()
  if (cust?.id) {
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (!cust.name && c.guestName) patch.name = c.guestName
    if (inserted) patch.message_count = (cust.message_count || 0) + 1
    if (createdAt && (!cust.last_message_at || createdAt > String(cust.last_message_at))) patch.last_message_at = createdAt
    await admin.from('cs_customers').update(patch).eq('id', cust.id)
  } else {
    const at = createdAt || new Date().toISOString()
    await admin.from('cs_customers').insert({
      user_id: userId, platform, from_id: fromId, industry, name: c.guestName || null,
      stage: 'new', message_count: 1, first_seen_at: at, last_message_at: at,
    })
  }
  return inserted || !ex
}
