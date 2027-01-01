// 客服出站佇列：連接器輪詢領取「待送」草稿（GET），送出後回報結果（POST）。
// 送出動作由連接器在使用者已登入的 OTA 後台用該平台自己的送訊 API 重放（見 content.js）。
// 以裝置 Bearer token 驗證。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'

// GET：領取本帳號待送的草稿（draft_status='to_send'）
export async function GET(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res || !auth.device) return auth.res ?? NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const userId = auth.device.userId

  const admin = createAdminClient()
  // 平台分流：各平台分頁只領自己平台的待送（Booking 分頁別領走 Agoda 的待送卻送不出）
  const platform = req.nextUrl.searchParams.get('platform') || ''
  if (req.nextUrl.searchParams.get('peek') === '1') {
    let q = admin.from('connector_cs_messages')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId).eq('draft_status', 'to_send')
      .not('draft_reply', 'is', null).not('reservation_id', 'is', null)
    if (platform) q = q.eq('platform', platform)
    const { count } = await q
    return NextResponse.json({ count: count ?? 0 })
  }
  // 回收逾時未回報的 sending（連接器中途掛掉）→ 重新可領（避免卡死）
  const staleBefore = new Date(Date.now() - 3 * 60_000).toISOString()
  await admin.from('connector_cs_messages').update({ draft_status: 'to_send' })
    .eq('user_id', userId).eq('draft_status', 'sending').or(`sent_at.is.null,sent_at.lt.${staleBefore}`)
  // 領取並「claim」成 sending，避免下一輪或並發重複送同一則（需有對話 id 才送得出去）
  let candQ = admin.from('connector_cs_messages')
    .select('id').eq('user_id', userId).eq('draft_status', 'to_send')
    .not('draft_reply', 'is', null).not('reservation_id', 'is', null)
  if (platform) candQ = candQ.eq('platform', platform)
  const { data: cand } = await candQ
    .order('created_at', { ascending: true }).limit(20)
  const ids = (cand ?? []).map(c => (c as { id: string }).id)
  if (ids.length === 0) return NextResponse.json({ items: [] })
  const { data, error } = await admin.from('connector_cs_messages')
    .update({ draft_status: 'sending', sent_at: new Date().toISOString() })
    .in('id', ids).eq('draft_status', 'to_send')
    .select('id, platform, reservation_id, draft_reply, message_id')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ items: data ?? [] })
}

// POST：回報送出結果 { results: [{ id, ok, sent_message_id?, error? }] }
export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res || !auth.device) return auth.res ?? NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const results: Array<{ id?: string; ok?: boolean; sent_message_id?: string; error?: string }> =
    Array.isArray(body?.results) ? body.results : []
  if (results.length === 0) return NextResponse.json({ error: '沒有結果' }, { status: 400 })

  const admin = createAdminClient()
  let updated = 0
  for (const r of results) {
    if (!r?.id) continue
    const patch: Record<string, unknown> = r.ok
      ? { draft_status: 'sent', sent_at: new Date().toISOString(), sent_message_id: r.sent_message_id || null }
      : { draft_status: 'send_failed', send_error: (r.error || '送出失敗').slice(0, 300) }
    const { data: row, error } = await admin.from('connector_cs_messages').update(patch)
      .eq('id', r.id).eq('user_id', userId).eq('draft_status', 'sending')
      .select('platform, reservation_id, draft_reply, guest_name').maybeSingle()
    if (!error) updated++
    // 送出成功 → 把這則我方回覆記到收件匣（cs_messages agent 氣泡），讓統一收件匣看得到已回覆內容
    if (r.ok && row?.reservation_id && (row.draft_reply || '').trim()) {
      try {
        await admin.from('cs_messages').insert({
          user_id: userId, industry: 'homestay', platform: row.platform, from_id: String(row.reservation_id),
          from_name: row.guest_name || null, message: '', reply: row.draft_reply, intent: 'agent',
        })
        const { data: cust } = await admin.from('cs_customers').select('id')
          .eq('user_id', userId).eq('platform', row.platform).eq('from_id', String(row.reservation_id)).eq('industry', 'homestay').maybeSingle()
        if (cust?.id) await admin.from('cs_customers').update({ last_message_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', cust.id)
      } catch { /* 記錄失敗不影響回報 */ }
    }
  }
  return NextResponse.json({ ok: true, updated })
}
