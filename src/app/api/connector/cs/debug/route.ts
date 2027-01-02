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
  // 分頁端(page)／背景(bg)／各 OTA 探針(agoda, trip_com…)分開存不同列，避免互相覆蓋
  const src = typeof status.source === 'string' ? status.source : ''
  const type = src === 'bg' ? 'connector_status_bg'
    : (src && src !== 'page') ? `connector_status_${src.replace(/[^a-z0-9_]/gi, '')}`
    : 'connector_status'
  const config: Record<string, unknown> = { ...status, received_at: new Date().toISOString() }
  const { data: cur } = await admin.from('cs_data_sources').select('id, config')
    .eq('user_id', userId).eq('type', type).maybeSingle()
  // 保留「最後一次有資料的樣本」：空回報（listN=0）常把有資料的樣本蓋掉，診斷時看不到
  const inSample = (status.sample && typeof status.sample === 'object' && Object.keys(status.sample).length) ? status.sample : null
  const prevSample = (cur?.config as { last_sample?: unknown } | null)?.last_sample ?? null
  config.last_sample = inSample || prevSample || null
  // Agoda 分類取樣同理保留最後一次有資料的，避免空回報蓋掉
  const inChat = (status.chatSample && typeof status.chatSample === 'object' && Object.keys(status.chatSample).length) ? status.chatSample : null
  const prevChat = (cur?.config as { last_chatSample?: unknown } | null)?.last_chatSample ?? null
  config.last_chatSample = inChat || prevChat || null
  // Agoda 送出請求樣本同理保留最後一次有資料的
  const inReq = (Array.isArray(status.reqSample) && status.reqSample.length) ? status.reqSample : null
  const prevReq = (cur?.config as { last_reqSample?: unknown } | null)?.last_reqSample ?? null
  config.last_reqSample = inReq || prevReq || null
  // Ctrip 分類取樣同理保留最後一次有資料的
  const inTrip = (status.tripSample && typeof status.tripSample === 'object' && Object.keys(status.tripSample).length) ? status.tripSample : null
  const prevTrip = (cur?.config as { last_tripSample?: unknown } | null)?.last_tripSample ?? null
  config.last_tripSample = inTrip || prevTrip || null
  // Ctrip 送出請求樣本同理保留最後一次有資料的
  const inTripReq = (Array.isArray(status.tripReqSample) && status.tripReqSample.length) ? status.tripReqSample : null
  const prevTripReq = (cur?.config as { last_tripReqSample?: unknown } | null)?.last_tripReqSample ?? null
  config.last_tripReqSample = inTripReq || prevTripReq || null
  // 房量寫入請求樣本（跨 OTA 房量同步探針）同理保留最後一次有資料的
  const inAvailReq = (Array.isArray(status.availReqSample) && status.availReqSample.length) ? status.availReqSample : null
  const prevAvailReq = (cur?.config as { last_availReqSample?: unknown } | null)?.last_availReqSample ?? null
  config.last_availReqSample = inAvailReq || prevAvailReq || null
  if (cur?.id) {
    const { error } = await admin.from('cs_data_sources').update({ config }).eq('id', cur.id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  } else {
    const { error } = await admin.from('cs_data_sources').insert({ user_id: userId, type, name: '連接器狀態', config })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
}
