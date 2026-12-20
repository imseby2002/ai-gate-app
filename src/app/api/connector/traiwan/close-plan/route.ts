// GET /api/connector/traiwan/close-plan — 外推關房計畫（我方 → TRAIWAN）。
// 回傳本帳號「非 OTA 直客/客服訂單」佔用的房號+日期，供連接器在已登入的 TRAIWAN 後台鎖房，避免 OTA 超賣。
// 裝置 Bearer token 驗證；唯讀。實際鎖房由連接器按鈕觸發、使用者自行執行。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'
import { computeOccupiedNights, todayYmdTW } from '@/lib/booking/traiwan-sync'

export async function GET(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res) return auth.res
  const userId = auth.device.userId

  const admin = createAdminClient()
  const { byRoom, nameByRoomNo } = await computeOccupiedNights(admin, userId)

  const plan = [...byRoom.entries()]
    .map(([room_no, set]) => ({ room_no, property_name: nameByRoomNo.get(room_no) || room_no, dates: [...set].sort() }))
    .filter(p => p.dates.length)
    .sort((a, b) => a.room_no.localeCompare(b.room_no))

  const allDates = plan.flatMap(p => p.dates).sort()
  const today = todayYmdTW()
  return NextResponse.json({
    plan,
    from: today,
    to: allDates.length ? allDates[allDates.length - 1] : today,
    total_nights: allDates.length,
  })
}
