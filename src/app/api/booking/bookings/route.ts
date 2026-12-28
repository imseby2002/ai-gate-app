import { fireItineraryChange } from '@/lib/marketing/group-notify'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getBnbContext } from '@/lib/bnb/context'
import { checkTraiwanConflict } from '@/lib/booking/traiwan-availability'
import { syncDailyRecordForBooking, clearDailyRecordForDeletedBooking } from '@/lib/booking/daily-sync'
import { findOrCreateOrder, autoBookingNo, AUTO_BOOKING_NO_PREFIX } from '@/lib/booking/orders'

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const sp = req.nextUrl.searchParams
  const property_id = sp.get('property_id')
  const status      = sp.get('status')
  const from        = sp.get('from')  // YYYY-MM-DD
  const to          = sp.get('to')
  const limit       = Math.min(parseInt(sp.get('limit') ?? '100'), 500)
  const slim        = sp.get('slim') === '1'

  // slim：日曆/列表只需的欄位，排除 raw_data 等大型 jsonb，payload 大幅縮小、換月更快
  const SLIM_COLS = 'id, property_id, guest_name, guest_phone, check_in, check_out, status, platform, source, num_guests, total_price, currency, is_paid, deposit_amount, ical_missing_since, properties(id, name, room_count)'

  let q = supabase
    .from('bookings')
    .select(slim ? SLIM_COLS : '*, properties(id, name, room_count)')
    .eq('user_id', ctx.ownerId)
    .order('check_in', { ascending: false })
    .limit(limit)

  if (property_id) q = q.eq('property_id', property_id)
  if (status)      q = q.eq('status', status)
  if (from)        q = q.gte('check_out', from)  // include bookings overlapping month start
  if (to)          q = q.lte('check_in', to)

  const { data, error } = await q
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // 讀取為純讀取：不在 GET 內做去重（去重會寫入＋重查，曾造成重查偶發回空 → 日曆顯示沒訂單，
  // 跳開再回來才正常）。去重統一在寫入／同步（ingest、iCal/email sync）階段處理。
  return NextResponse.json({ bookings: data ?? [] })
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const {
    property_id, platform = 'manual', platform_booking_id,
    guest_name, guest_email, guest_phone,
    check_in, check_out, num_guests = 1,
    total_price, currency = 'TWD', status = 'confirmed',
    special_requests, notes, source = 'manual', extras = {},
  } = body

  if (!check_in || !check_out) return NextResponse.json({ error: '入住/退房日期必填' }, { status: 400 })

  // 空字串要當成沒填單號，不能直接存成 ''——bookings 的唯一鍵（migration 140）
  // 只排除 platform_booking_id 為 null 的情況，'' 仍算「有值」，兩筆都留空單號的
  // 手動訂單會撞到同一把唯一鍵，讓使用者看到看不懂的原始 DB 錯誤。
  const pbid: string | null = (platform_booking_id ?? '').trim() || null

  // 同一 user_id+platform+platform_booking_id+property_id 有唯一限制（見 migration 140，
  // 只排除 null 單號），取消過的訂單不會被刪除，只是 status 改 cancelled，所以「取消
  // 再重新輸入同一張訂單」（含都沒填單號）會撞到這個唯一鍵。與其讓使用者看到原始的
  // DB 錯誤訊息，比對到既有的取消訂單就直接重新啟用；比對到「非取消」的既有訂單則
  // 視為真的重複，給清楚的錯誤訊息。
  let existingId: string | null = null
  if (property_id) {
    let q = supabase
      .from('bookings')
      .select('id, status')
      .eq('user_id', ctx.ownerId)
      .eq('platform', platform)
      .eq('property_id', property_id)
    // 沒填單號（含自動編號 M-）時，只有「同房型同入住/退房日」才視為重複輸入
    q = pbid
      ? q.eq('platform_booking_id', pbid)
      : q.or(`platform_booking_id.is.null,platform_booking_id.like.${AUTO_BOOKING_NO_PREFIX}%`).eq('check_in', check_in).eq('check_out', check_out)
    const { data: rows } = await q.limit(20)
    const existing = rows?.find(b => b.status !== 'cancelled') ?? rows?.[0]
    if (existing) {
      if (existing.status !== 'cancelled') {
        return NextResponse.json({
          error: pbid
            ? `訂單號碼 ${pbid} 已存在（此房型），請確認是否重複輸入`
            : '這個房型同一入住/退房日已經有一筆沒填訂單號碼的訂單了，請確認是否重複輸入，或補上訂單號碼以便區分',
        }, { status: 409 })
      }
      existingId = existing.id
    }
  }

  // 沒填單號：沿用重新啟用的那筆原單號，否則自動編號（見 autoBookingNo）
  let finalPbid: string = pbid ?? ''
  if (!pbid) {
    const { data: prev } = existingId ? await supabase.from('bookings').select('platform_booking_id').eq('id', existingId).maybeSingle() : { data: null }
    finalPbid = prev?.platform_booking_id || autoBookingNo()
  }

  // 下訂即時查（後台手動直訂）：只對 manual/direct 的新直訂查 TRAIWAN 擋跨通路超賣；
  // OTA/通路匯入不查（它們本來就在 TRAIWAN）。body.force=true 可由後台人員強制覆寫。
  // 用 admin client 才讀得到 service-role 專用的 automation_sessions；fail-open：查不到不擋。
  if ((platform === 'manual' || platform === 'direct') && !body.force && property_id && status !== 'cancelled') {
    try {
      const admin = createAdminClient()
      const { data: prop } = await admin.from('properties').select('name').eq('id', property_id).single()
      if (prop?.name) {
        const tw = await checkTraiwanConflict(admin, {
          userId: ctx.ownerId, propertyName: prop.name, checkIn: check_in, checkOut: check_out,
        })
        if (tw.conflict) {
          return NextResponse.json({
            error: 'TRAIWAN 顯示此房型所選日期已被預訂（通路已售）。確認無誤要強制建立，請加 force。',
            conflict: 'traiwan',
          }, { status: 409 })
        }
      }
    } catch { /* 即時查異常不擋 */ }
  }

  // 訂單資料結構重整第二階段：不管是不是多房型，每一筆房型明細都要掛在一張真正
  // 的訂單（booking_orders）下面，不能再只靠 platform_booking_id 軟性關聯。
  const orderId = await findOrCreateOrder(supabase, ctx.ownerId, platform, finalPbid, {
    guest_name, guest_email, guest_phone, currency, special_requests, notes, source,
  })

  const payload = {
    user_id: ctx.ownerId, order_id: orderId, property_id, platform, platform_booking_id: finalPbid,
    guest_name, guest_email, guest_phone,
    check_in, check_out, num_guests, total_price, currency,
    status, special_requests, notes, source, extras,
  }

  const { data, error } = existingId
    ? await supabase.from('bookings').update(payload).eq('id', existingId).select().single()
    : await supabase.from('bookings').insert(payload).select().single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  // 新訂單當天的每日入住記錄若已存在且是空白，直接帶入，不用等使用者重新整理每日入住頁面
  if (data) await syncDailyRecordForBooking(supabase, ctx.ownerId, data)
  return NextResponse.json({ booking: data })
}

export async function PUT(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const { id, ...rest } = body
  if (!id) return NextResponse.json({ error: 'id 必填' }, { status: 400 })

  // 修改前先取舊資料——若房型或入住日被改掉，才知道要清哪一筆舊的每日入住記錄
  const { data: before } = await supabase
    .from('bookings')
    .select('id, property_id, guest_name, platform_booking_id, total_price, platform, check_in, check_out, status, deposit_amount, is_paid')
    .eq('id', id).eq('user_id', ctx.ownerId).maybeSingle()

  const { data, error } = await supabase
    .from('bookings')
    .update({ ...rest, updated_at: new Date().toISOString() })
    .eq('id', id).eq('user_id', ctx.ownerId)
    .select().single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  // 訂單管理跟每日入住不論從哪一邊改，另一邊都要跟著同步
  if (data) await syncDailyRecordForBooking(supabase, ctx.ownerId, data, before)
  // 入住／退房日、房型、狀態有變 → 依設定通知持有人轉達到群組
  if (data) await fireItineraryChange(ctx.ownerId, before, data)
  return NextResponse.json({ booking: data })
}

export async function DELETE(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await req.json()

  const { data: booking } = await supabase
    .from('bookings')
    .select('id, property_id, guest_name, platform_booking_id, total_price, platform, check_in, status, deposit_amount, is_paid')
    .eq('id', id).eq('user_id', ctx.ownerId).maybeSingle()

  const { error } = await supabase.from('bookings').delete().eq('id', id).eq('user_id', ctx.ownerId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (booking) await clearDailyRecordForDeletedBooking(supabase, ctx.ownerId, booking)
  return NextResponse.json({ ok: true })
}
