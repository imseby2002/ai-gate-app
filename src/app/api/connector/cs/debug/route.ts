// 連接器狀態診斷：連接器 POST 自己的狀態，存進 cs_data_sources(type='connector_status')，
// 供「客服草稿」頁顯示，純診斷用（不含個資）。以裝置 Bearer token 驗證。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'

export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res || !auth.device) return auth.res ?? NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const status = (body?.status && typeof body.status === 'object') ? body.status : null
  if (!status) return NextResponse.json({ error: '沒有狀態' }, { status: 400 })

  const admin = createAdminClient()
  // 分頁端(page)與背景(bg)分開存不同列，避免讀改寫競態互相覆蓋
  const type = status.source === 'bg' ? 'connector_status_bg' : 'connector_status'
  const config = { ...status, received_at: new Date().toISOString() }
  const { data: cur } = await admin.from('cs_data_sources').select('id')
    .eq('user_id', userId).eq('type', type).maybeSingle()
  if (cur?.id) {
    const { error } = await admin.from('cs_data_sources').update({ config }).eq('id', cur.id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  } else {
    const { error } = await admin.from('cs_data_sources').insert({ user_id: userId, type, name: '連接器狀態', config })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
}
