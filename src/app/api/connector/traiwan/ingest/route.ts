// POST /api/connector/traiwan/ingest — TRAIWAN PMS 讀後台連接器推送。
// 使用者在自己已登入的 TRAIWAN 後台（pms.traiwan.com）由連接器讀取「日曆已售清單 + 訂單詳情」，
// 把每筆訂單（含第三方通路、入住人數、特殊需求）送來；此端點比對房源、對帳去重後寫入 bookings。
// 與全自動擷取器 scripts/traiwan 共用 upsertTraiwanBookings 寫入邏輯。
// 以裝置 Bearer token 驗證（requireBookingDevice），唯讀：不自動操作平台、不自動發文。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'
import { upsertTraiwanBookings, type TraiwanRecord } from '@/lib/booking/traiwan-ingest'

export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res) return auth.res
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const records: TraiwanRecord[] = Array.isArray(body?.records) ? body.records : []
  if (records.length === 0) return NextResponse.json({ error: '沒有訂單資料' }, { status: 400 })
  if (records.length > 500) return NextResponse.json({ error: '單次最多 500 筆' }, { status: 400 })

  const admin = createAdminClient()
  const result = await upsertTraiwanBookings(admin, userId, records)
  return NextResponse.json(result)
}
