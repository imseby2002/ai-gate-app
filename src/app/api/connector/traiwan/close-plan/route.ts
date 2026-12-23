// GET /api/connector/traiwan/close-plan — 外推關房計畫（我方 → TRAIWAN）。
// 回傳本帳號「非 OTA 直客/客服訂單」佔用的房號+日期，供連接器在已登入的 TRAIWAN 後台鎖房，避免 OTA 超賣。
// 裝置 Bearer token 驗證；唯讀。實際鎖房由連接器按鈕觸發、使用者自行執行。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'
import { computeOccupiedNights, computeOwnerBlockNights, todayYmdTW } from '@/lib/booking/traiwan-sync'

export async function GET(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res) return auth.res
  const userId = auth.device.userId

  const admin = createAdminClient()
  const { byRoom, nameByRoomNo, keys } = await computeOccupiedNights(admin, userId)
  const blockKeys = await computeOwnerBlockNights(admin, userId)

  // 關房(owner_block) 且非訂單佔用 → 僅供後台
  const backendByRoom = new Map<string, Set<string>>()
  for (const key of blockKeys) {
    if (keys.has(key)) continue
    const [room_no] = key.split('|'); const date = key.slice(room_no.length + 1)
    let set = backendByRoom.get(room_no)
    if (!set) { set = new Set(); backendByRoom.set(room_no, set) }
    set.add(date)
  }

  const toPlan = (m: Map<string, Set<string>>) => [...m.entries()]
    .map(([room_no, set]) => ({ room_no, property_name: nameByRoomNo.get(room_no) || room_no, dates: [...set].sort() }))
    .filter(p => p.dates.length)
    .sort((a, b) => a.room_no.localeCompare(b.room_no))

  const full = toPlan(byRoom)          // 訂單佔用 → ROOM_FULL（設滿）
  const backend = toPlan(backendByRoom) // 關房 → BACKEND_ONLY（僅供後台）
  const allDates = [...full, ...backend].flatMap(p => p.dates).sort()
  const today = todayYmdTW()
  return NextResponse.json({
    full, backend,
    plan: full, // 相容舊版連接器（舊版只讀 plan 當設滿）
    from: today,
    to: allDates.length ? allDates[allDates.length - 1] : today,
    total_nights: allDates.length,
  })
}
