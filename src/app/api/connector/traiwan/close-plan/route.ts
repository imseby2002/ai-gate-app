// GET /api/connector/traiwan/close-plan — 外推關房計畫（TRAIWAN 雙向同步的「我方→TRAIWAN」方向）。
// 回傳本帳號「非 OTA 的直客/客服訂單」佔用的房號+日期，供連接器在使用者已登入的 TRAIWAN 後台，
// 把這些夜晚「鎖房」（CLOSE_ROOM），避免客人在客服系統/後台直接訂房後，OTA 仍可超賣。
// OTA 訂單（agoda/booking/trip/airbnb…，含 ical/email/traiwan 同步進來者）不在此清單：那些由 TRAIWAN 自身通路同步處理。
// 以裝置 Bearer token 驗證；本端點唯讀，不操作平台。實際關房由連接器按鈕觸發、使用者自行執行。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'

const pad = (n: number) => String(n).padStart(2, '0')
function todayYmd(): string {
  // 以台灣時間（UTC+8）取今天，連接器端也在台灣
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
function addDays(ymd: string, n: number): string {
  const d = new Date(ymd + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + n)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
// 展開 [check_in, check_out) 的每一晚
function nights(checkIn: string, checkOut: string): string[] {
  const out: string[] = []
  for (let d = checkIn; d < checkOut; d = addDays(d, 1)) out.push(d)
  return out
}

export async function GET(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res) return auth.res
  const userId = auth.device.userId

  const admin = createAdminClient()
  const today = todayYmd()

  // 房源：房名以房號開頭（201/202/301/302/401）→ 以房號對應 TRAIWAN 房號
  const { data: props } = await admin.from('properties')
    .select('id, name').eq('user_id', userId).eq('status', 'active')
  const properties = (props ?? []) as Array<{ id: string; name: string }>
  const roomNoById = new Map<string, string>()
  const nameById = new Map<string, string>()
  for (const p of properties) {
    const m = p.name.match(/^(\d{3})/)
    if (m) roomNoById.set(p.id, m[1])
    nameById.set(p.id, p.name)
  }

  // 直客/後台訂單（非 OTA、非同步進來者）：platform=manual/direct 且 source 非 ical/email/traiwan
  const { data: directRows } = await admin.from('bookings')
    .select('property_id, check_in, check_out, platform, source, status')
    .eq('user_id', userId)
    .in('platform', ['manual', 'direct'])
    .in('status', ['pending', 'confirmed'])
    .gt('check_out', today)
  // 官網/客服系統訂房（公開訂房）：皆屬我方直客，TRAIWAN 不會自己知道
  const { data: publicRows } = await admin.from('public_bookings')
    .select('property_id, check_in, check_out, status')
    .eq('host_user_id', userId)
    .in('status', ['pending', 'confirmed'])
    .gt('check_out', today)

  // room_no → Set<date>
  const byRoom = new Map<string, Set<string>>()
  const addNights = (propertyId: string | null, ci: unknown, co: unknown) => {
    if (!propertyId) return
    const roomNo = roomNoById.get(propertyId)
    if (!roomNo) return
    if (typeof ci !== 'string' || typeof co !== 'string' || co <= ci) return
    let set = byRoom.get(roomNo)
    if (!set) { set = new Set(); byRoom.set(roomNo, set) }
    for (const d of nights(ci < today ? today : ci, co)) set.add(d)
  }

  for (const r of (directRows ?? []) as Array<{ property_id: string | null; check_in: string; check_out: string; source: string | null }>) {
    const src = (r.source || '').toLowerCase()
    if (src === 'ical' || src === 'email' || src === 'traiwan' || src === 'connector') continue
    addNights(r.property_id, r.check_in, r.check_out)
  }
  for (const r of (publicRows ?? []) as Array<{ property_id: string | null; check_in: string; check_out: string }>) {
    addNights(r.property_id, r.check_in, r.check_out)
  }

  // 整理成 room_no → property_name + 排序日期
  const nameByRoomNo = new Map<string, string>()
  for (const [id, no] of roomNoById) if (!nameByRoomNo.has(no)) nameByRoomNo.set(no, nameById.get(id) || no)

  const plan = [...byRoom.entries()]
    .map(([room_no, set]) => ({ room_no, property_name: nameByRoomNo.get(room_no) || room_no, dates: [...set].sort() }))
    .filter(p => p.dates.length)
    .sort((a, b) => a.room_no.localeCompare(b.room_no))

  const allDates = plan.flatMap(p => p.dates)
  return NextResponse.json({
    plan,
    from: today,
    to: allDates.length ? allDates.sort()[allDates.length - 1] : today,
    total_nights: allDates.length,
  })
}
