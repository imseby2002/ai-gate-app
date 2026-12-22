// TRAIWAN 雙向同步（我方 → TRAIWAN）共用邏輯。
// 「佔用房晚」= 我方系統內**所有**有效訂單（bookings 任何平台/來源，含 Trip/Agoda 等經未接 TRAIWAN 的通路進來者，
// 以及 public_bookings）在 pending/confirmed、未退房狀態下佔用的房號+日期。
// 關鍵：只要系統有、而 TRAIWAN 該格尚未是「已售訂單」，就要在 TRAIWAN 佔位（設滿），避免超賣；
// TRAIWAN 自己已有的訂單（該格已售）由連接器端的 sold 判斷略過，不重複。
import type { SupabaseClient } from '@supabase/supabase-js'

const pad = (n: number) => String(n).padStart(2, '0')
export function todayYmdTW(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000) // 台灣 UTC+8
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
export function addDays(ymd: string, n: number): string {
  const d = new Date(ymd + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + n)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
function nights(checkIn: string, checkOut: string): string[] {
  const out: string[] = []
  for (let d = checkIn; d < checkOut; d = addDays(d, 1)) out.push(d)
  return out
}

export interface OccupiedResult {
  keys: Set<string>                      // `${room_no}|${date}`
  byRoom: Map<string, Set<string>>       // room_no → Set<date>
  nameByRoomNo: Map<string, string>      // room_no → property_name
}

// 房名以房號（201/202/301/302/401）開頭 → 以房號對應 TRAIWAN
export async function computeOccupiedNights(
  admin: SupabaseClient, userId: string,
): Promise<OccupiedResult> {
  const today = todayYmdTW()

  const { data: props } = await admin.from('properties')
    .select('id, name').eq('user_id', userId).eq('status', 'active')
  const properties = (props ?? []) as Array<{ id: string; name: string }>
  const roomNoById = new Map<string, string>()
  const nameByRoomNo = new Map<string, string>()
  for (const p of properties) {
    const m = p.name.match(/^(\d{3})/)
    if (!m) continue
    roomNoById.set(p.id, m[1])
    if (!nameByRoomNo.has(m[1])) nameByRoomNo.set(m[1], p.name)
  }

  // 系統內所有有效訂單（任何平台/來源）：只要系統有、TRAIWAN 該格未售，就要佔位設滿，避免超賣
  const { data: directRows } = await admin.from('bookings')
    .select('property_id, check_in, check_out, source')
    .eq('user_id', userId)
    .in('status', ['pending', 'confirmed'])
    .gt('check_out', today)
  const { data: publicRows } = await admin.from('public_bookings')
    .select('property_id, check_in, check_out')
    .eq('host_user_id', userId)
    .in('status', ['pending', 'confirmed'])
    .gt('check_out', today)

  const byRoom = new Map<string, Set<string>>()
  const keys = new Set<string>()
  const add = (propertyId: string | null, ci: unknown, co: unknown) => {
    if (!propertyId) return
    const roomNo = roomNoById.get(propertyId)
    if (!roomNo) return
    if (typeof ci !== 'string' || typeof co !== 'string' || co <= ci) return
    let set = byRoom.get(roomNo)
    if (!set) { set = new Set(); byRoom.set(roomNo, set) }
    for (const d of nights(ci < today ? today : ci, co)) { set.add(d); keys.add(`${roomNo}|${d}`) }
  }

  for (const r of (directRows ?? []) as Array<{ property_id: string | null; check_in: string; check_out: string; source: string | null }>) {
    add(r.property_id, r.check_in, r.check_out)
  }
  for (const r of (publicRows ?? []) as Array<{ property_id: string | null; check_in: string; check_out: string }>) {
    add(r.property_id, r.check_in, r.check_out)
  }

  return { keys, byRoom, nameByRoomNo }
}

// 我方「關房」房晚（blocked_dates 的 owner_block；OTA iCal 封鎖 reason='booking' 不算）。
// 用於出站把關房的房晚在 TRAIWAN 設「僅供後台」。回傳 `${room_no}|${date}`。
export async function computeOwnerBlockNights(
  admin: SupabaseClient, userId: string,
): Promise<Set<string>> {
  const today = todayYmdTW()
  const { data: props } = await admin.from('properties')
    .select('id, name').eq('user_id', userId).eq('status', 'active')
  const roomNoById = new Map<string, string>()
  for (const p of (props ?? []) as Array<{ id: string; name: string }>) {
    const m = p.name.match(/^(\d{3})/)
    if (m) roomNoById.set(p.id, m[1])
  }
  const { data: blocks } = await admin.from('blocked_dates')
    .select('property_id, date')
    .eq('user_id', userId).eq('reason', 'owner_block').gte('date', today)
  const keys = new Set<string>()
  for (const b of (blocks ?? []) as Array<{ property_id: string | null; date: string }>) {
    if (!b.property_id) continue
    const no = roomNoById.get(b.property_id)
    if (no && typeof b.date === 'string') keys.add(`${no}|${b.date}`)
  }
  return keys
}
