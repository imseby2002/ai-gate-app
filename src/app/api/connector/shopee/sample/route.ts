// POST /api/connector/shopee/sample — 蝦皮連接器擷取階段：接收瀏覽器端看到的賣家中心網路請求樣本
// （已遮罩帳號/權杖）與目前畫面上疑似聊天室的文字片段，存起來供校準真正的聊天室擷取用。
// 這一版不會出現在任何客服收件匣，純粹是開發校準資料。以裝置 Bearer token 驗證。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'

export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res || !auth.device) return auth.res ?? NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const requests = Array.isArray(body?.requests) ? body.requests.slice(0, 300) : []
  const netCapture = Array.isArray(body?.netCapture) ? body.netCapture.slice(0, 50) : []
  const dom = body?.dom && typeof body.dom === 'object' ? body.dom : null
  if (!requests.length && !dom && !netCapture.length) return NextResponse.json({ error: '沒有樣本' }, { status: 400 })

  const admin = createAdminClient()
  const config = {
    captured_at: typeof body?.capturedAt === 'string' ? body.capturedAt : new Date().toISOString(),
    page_url: typeof body?.pageUrl === 'string' ? body.pageUrl.slice(0, 300) : null,
    requests,
    net_capture: netCapture,
    dom,
    received_at: new Date().toISOString(),
  }
  const { data: cur } = await admin.from('cs_data_sources').select('id')
    .eq('user_id', userId).eq('type', 'shopee_sample').maybeSingle()
  if (cur?.id) await admin.from('cs_data_sources').update({ config }).eq('id', cur.id)
  else await admin.from('cs_data_sources').insert({ user_id: userId, type: 'shopee_sample', name: '蝦皮連接器樣本', config })

  return NextResponse.json({ ok: true, stored: requests.length, netCapture: netCapture.length, dom: !!dom })
}
