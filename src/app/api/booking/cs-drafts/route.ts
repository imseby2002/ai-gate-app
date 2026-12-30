// 客服草稿 API：列出連接器讀到的客人訊息與 AI 草稿，供房東檢視；可改草稿狀態或內容。
// 讀取/更新一律限本人（以 getBnbContext 的 ownerId 過濾）。
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getBnbContext } from '@/lib/bnb/context'

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const status = req.nextUrl.searchParams.get('status')   // 可選：new / sent / dismissed
  const admin = createAdminClient()
  let q = admin.from('connector_cs_messages')
    .select('id, platform, reservation_id, guest_name, content, msg_created_at, draft_reply, draft_provider, draft_status, created_at')
    .eq('user_id', ctx.ownerId)
    .order('created_at', { ascending: false })
    .limit(200)
  if (status) q = q.eq('draft_status', status)
  const { data, error } = await q
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // 自動送偏好（沿用 handoff 閘；預設關）
  const { data: pref } = await admin.from('cs_data_sources').select('config')
    .eq('user_id', ctx.ownerId).eq('type', 'source_prefs').maybeSingle()
  const autoSend = (pref?.config as { otaAutoSend?: boolean } | null)?.otaAutoSend === true

  // 連接器診斷狀態（分頁/背景兩列，純供顯示）
  const { data: csRows } = await admin.from('cs_data_sources').select('type, config')
    .eq('user_id', ctx.ownerId).in('type', ['connector_status', 'connector_status_bg'])
  const page = csRows?.find(r => r.type === 'connector_status')?.config ?? null
  const bg = csRows?.find(r => r.type === 'connector_status_bg')?.config ?? null
  const connectorStatus = (page || bg) ? { page, bg } : null

  return NextResponse.json({ drafts: data ?? [], autoSend, connectorStatus })
}

export async function PATCH(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const admin = createAdminClient()

  const body = await req.json().catch(() => ({}))

  // 切換自動送偏好
  if (typeof body?.autoSend === 'boolean') {
    const { data: cur } = await admin.from('cs_data_sources').select('id, config')
      .eq('user_id', ctx.ownerId).eq('type', 'source_prefs').maybeSingle()
    const config = { ...((cur?.config as Record<string, unknown>) || {}), otaAutoSend: body.autoSend }
    const { error } = cur?.id
      ? await admin.from('cs_data_sources').update({ config }).eq('id', cur.id)
      : await admin.from('cs_data_sources').insert({ user_id: ctx.ownerId, type: 'source_prefs', name: '客服偏好', config })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true, autoSend: body.autoSend })
  }

  const id: string | undefined = body?.id
  if (!id) return NextResponse.json({ error: 'id 必填' }, { status: 400 })
  const patch: Record<string, unknown> = {}
  // to_send：排入出站佇列讓連接器送出
  if (typeof body?.draft_status === 'string' && ['new', 'to_send', 'sent', 'dismissed'].includes(body.draft_status)) patch.draft_status = body.draft_status
  if (typeof body?.draft_reply === 'string') patch.draft_reply = body.draft_reply
  if (Object.keys(patch).length === 0) return NextResponse.json({ error: '沒有要更新的欄位' }, { status: 400 })

  const { error } = await admin.from('connector_cs_messages').update(patch).eq('id', id).eq('user_id', ctx.ownerId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
