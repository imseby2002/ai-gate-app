// GET /api/connector/traiwan/open-plan — 撤銷關房計畫（我方 → TRAIWAN 反向）。
// 回傳「我方曾經關過（traiwan_locks）、但現在系統已無該直客訂房」的房號+日期，供連接器把房間開回（OPEN_ROOM）。
// 只開我們自己關的房；房東手動關的房不在此清單（未被記錄）。裝置 Bearer token 驗證；唯讀。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'
import { computeOccupiedNights, computeOwnerBlockNights, todayYmdTW } from '@/lib/booking/traiwan-sync'

export async function GET(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res) return auth.res
  const userId = auth.device.userId

  const admin = createAdminClient()
  const today = todayYmdTW()

  const { keys } = await computeOccupiedNights(admin, userId)
  const blockKeys = await computeOwnerBlockNights(admin, userId)
  // 訂單佔用 或 房東關房(owner_block) 都算「仍需關著」，不可開回
  const held = new Set<string>([...keys, ...blockKeys])

  // 我方關房紀錄（今天以後）
  const { data: locks } = await admin.from('traiwan_locks')
    .select('room_no, date').eq('user_id', userId).gte('date', today)

  // 已不再被任何訂單佔用且非房東關房 → 可開回
  const toOpen = ((locks ?? []) as Array<{ room_no: string; date: string }>)
    .filter(l => !held.has(`${l.room_no}|${l.date}`))

  // 整理成 room_no → 排序日期
  const byRoom = new Map<string, string[]>()
  for (const l of toOpen) {
    const arr = byRoom.get(l.room_no) || []
    arr.push(l.date); byRoom.set(l.room_no, arr)
  }
  const plan = [...byRoom.entries()]
    .map(([room_no, dates]) => ({ room_no, dates: dates.sort() }))
    .sort((a, b) => a.room_no.localeCompare(b.room_no))

  return NextResponse.json({ plan, total_nights: toOpen.length })
}
