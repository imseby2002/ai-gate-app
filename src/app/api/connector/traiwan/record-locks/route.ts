// POST /api/connector/traiwan/record-locks — 記錄連接器實際在 TRAIWAN 做過的鎖房/開房。
// body: { closed?: [{room_no,date}], opened?: [{room_no,date}] }
// closed → 寫入 traiwan_locks（我方關過的房晚，供日後撤銷關房判斷）；opened → 從 traiwan_locks 刪除。
// 裝置 Bearer token 驗證。只記錄狀態，不操作平台。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'

const isYmd = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
type Cell = { room_no: string; date: string }
function clean(arr: unknown): Cell[] {
  if (!Array.isArray(arr)) return []
  const out: Cell[] = []
  for (const x of arr) {
    const room_no = String((x as Cell)?.room_no || '').match(/\d{3}/)?.[0]
    const date = (x as Cell)?.date
    if (room_no && isYmd(date)) out.push({ room_no, date })
  }
  return out.slice(0, 1000)
}

export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res) return auth.res
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const closed = clean(body?.closed)
  const opened = clean(body?.opened)

  const admin = createAdminClient()
  let recorded = 0, removed = 0
  const errors: string[] = []

  if (closed.length) {
    const rows = closed.map(c => ({ user_id: userId, room_no: c.room_no, date: c.date }))
    const { error } = await admin.from('traiwan_locks')
      .upsert(rows, { onConflict: 'user_id,room_no,date', ignoreDuplicates: true })
    if (error) errors.push(`記錄關房：${error.message}`)
    else recorded = rows.length
  }

  for (const o of opened) {
    const { error } = await admin.from('traiwan_locks').delete()
      .eq('user_id', userId).eq('room_no', o.room_no).eq('date', o.date)
    if (error) errors.push(`清除關房紀錄 ${o.room_no} ${o.date}：${error.message}`)
    else removed++
  }

  return NextResponse.json({ recorded, removed, errors })
}
