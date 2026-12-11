// POST /api/connector/booking/ingest — Booking.com 讀後台外掛推送「已登入後台看到的訂單」。
// 外掛讀的是民宿主自己已登入的 Booking.com extranet 頁面（非爬蟲登入），把每筆訂單的
// 單號／姓名／房型／日期／金額送來；此端點比對房源、去重後寫入 bookings。
// 以裝置 Bearer token 驗證（requireBookingDevice），不做無人值守的自動發文或操作平台。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'
import { findOrCreateOrder } from '@/lib/booking/orders'
import { syncDailyRecordForBooking } from '@/lib/booking/daily-sync'
import { hasRealGuestName, deduplicateBookings } from '@/lib/booking/dedup'
import { detectAndAlertConflicts } from '@/lib/booking/conflict-alert'
import { matchPropertyByName } from '@/lib/booking/email-sync'

// 連接器支援的平台（讀各家後台）。別名正規化：ctrip→trip_com、expedia 保留。
const PLATFORM_ALIASES: Record<string, string> = {
  booking_com: 'booking_com', 'booking.com': 'booking_com', booking: 'booking_com',
  agoda: 'agoda', 'agoda.com': 'agoda',
  trip_com: 'trip_com', 'trip.com': 'trip_com', ctrip: 'trip_com', 'ctrip.com': 'trip_com',
  asiayo: 'asiayo', 'asiayo.com': 'asiayo',
  expedia: 'expedia', 'expedia.com': 'expedia',
  airbnb: 'airbnb', easytravel: 'easytravel',
}
function normalizePlatform(p: unknown): string | null {
  const key = String(p ?? '').trim().toLowerCase()
  return PLATFORM_ALIASES[key] ?? null
}
const isYmd = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)

interface IncomingReservation {
  platform?: string // booking_com / agoda / trip_com(ctrip) / asiayo / expedia …
  confirmation_id?: string
  guest_name?: string
  room_name?: string
  check_in?: string
  check_out?: string
  total_price?: number | null
  num_guests?: number | null
  status?: string // 'cancelled' | 'confirmed'（外掛自行判斷後台列表狀態）
}

// 清理各平台房名尾端的括號 ID（如 Agoda roomTypeName「山景雙人房 (6804244)」→「山景雙人房」），
// 避免括號內 ID 干擾房號比對，並讓房名對應更乾淨一致。
function cleanRoomName(roomName: string | undefined): string | null {
  const n = (roomName ?? '').trim()
  if (!n) return null
  return n.replace(/\s*[（(]\s*\d{3,}\s*[)）]\s*$/, '').trim() || n
}

type PropRow = { id: string; name: string; name_aliases: string[] }

// 把後台房型名稱比對到系統房源（傳入「原始」房名，內部自行清理）：
// 1) 房號優先：房名含系統房號（如 Expedia「…(302)」）→ 強訊號，優先於模糊比對，
//    並以系統房號開頭精準比對，避開 Agoda roomTypeId（如 6804244）誤中。
// 2) 名稱/別名比對（清理後；與 Email 同步共用同一套 name_aliases）。
function matchProperty(rawRoom: string | undefined, props: PropRow[]): string | null {
  const raw = (rawRoom ?? '').trim()
  if (!raw) return null
  for (const p of props) {
    const pn = p.name.match(/^\d{2,4}/)?.[0]
    if (pn && raw.includes(pn)) return p.id
  }
  const cleaned = cleanRoomName(raw) ?? raw
  return matchPropertyByName(cleaned, props)
}

export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res) return auth.res
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const reservations: IncomingReservation[] = Array.isArray(body?.reservations) ? body.reservations : []
  // 對帳（可選）：連接器手動擷取時，連同「這次在後台列表看到的所有有效訂單號」與涵蓋日期範圍
  // 一起送來，用來找出「系統有、但平台這次已經看不到」的訂單（多半是平台已取消，但 Agoda 等
  // 列表 API 不給取消狀態，取消後只是從列表消失）。詳見函式結尾的對帳處理。
  const reconcile = (body?.reconcile && typeof body.reconcile === 'object') ? body.reconcile as {
    platform?: string; confirmation_ids?: unknown; coverage_from?: string; coverage_to?: string
  } : null
  if (reservations.length === 0 && !reconcile) return NextResponse.json({ error: '沒有訂單資料' }, { status: 400 })
  if (reservations.length > 200) return NextResponse.json({ error: '單次最多 200 筆' }, { status: 400 })

  const admin = createAdminClient()
  const { data: propRows } = await admin.from('properties').select('id, name, name_aliases').eq('user_id', userId)
  const props: PropRow[] = (propRows ?? []).map(p => ({
    id: p.id as string, name: p.name as string, name_aliases: (p.name_aliases as string[] | null) ?? [],
  }))


  // 整批可帶一個預設平台（body.platform），個別訂單也可自帶 platform 覆蓋
  const defaultPlatform = normalizePlatform(body?.platform)

  const result = { received: reservations.length, created: 0, updated: 0, cancelled: 0, skipped: 0, errors: [] as string[] }
  // 受影響房源，迴圈結束後統一去重，收斂跨來源重複（連接器 vs iCal 佔位：單號不同無法靠
  // platform_booking_id 併單，須靠日期重疊的 dedup 合併；與 email/iCal 同步結尾一致）。
  const affectedProps = new Set<string>()

  for (const r of reservations) {
    const platform = normalizePlatform(r.platform) ?? defaultPlatform
    if (!platform) { result.skipped++; continue }
    const confId = (r.confirmation_id ?? '').trim()
    if (!confId) { result.skipped++; continue }
    // Agoda 後台的非訂單物件（房價/庫存/促銷方案等）會帶較短的內部 ID，content.js 的通用
    // 啟發式有時誤判成訂單——房價/庫存類無姓名房名、方案類則把方案名（早餐/不含早餐/
    // Breakfast）冒充成姓名。真實 Agoda 訂單號一律是 10 位數字，故 Agoda 純數字 id < 10 位
    // 一律視為非訂單，不看有沒有「姓名」。
    if (platform === 'agoda' && /^\d{1,9}$/.test(confId)) { result.skipped++; continue }
    // 遠期哨兵退房日（如方案物件的 9999-12-31）絕非真實訂單，任何平台一律略過。
    if (isYmd(r.check_out) && r.check_out >= '2900-01-01') { result.skipped++; continue }
    const checkIn = isYmd(r.check_in) ? r.check_in : null
    const isCancel = (r.status ?? '').toLowerCase() === 'cancelled'

    // 找同單號既有訂單（跨來源：connector/email/iCal 同一張 OTA 訂單視為同一筆，含已取消）
    // 連接器為權威來源，一律合併進既有那筆，避免跨來源各存一份造成重複與狀態打架。
    const { data: existingRows } = await admin.from('bookings')
      .select('id, property_id, guest_name, guest_email, guest_phone, total_price, num_guests, check_in, check_out, status, platform, source')
      .eq('user_id', userId).eq('platform', platform).eq('platform_booking_id', confId)
    // 優先合併到「已配房」那筆，其次非取消，最後任一
    const existing = (existingRows ?? []).slice().sort((a, b) => {
      const s = (x: typeof a) => (x.property_id ? 2 : 0) + (x.status !== 'cancelled' ? 1 : 0)
      return s(b) - s(a)
    })[0]

    // 取消：後台顯示已取消 → 把系統這筆也標取消並釋出房況
    if (isCancel) {
      if (existing && existing.status !== 'cancelled') {
        await admin.from('bookings').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', existing.id)
        await admin.from('blocked_dates').delete().eq('booking_id', existing.id)
        await syncDailyRecordForBooking(admin, userId, { ...existing, status: 'cancelled' }).catch(() => {})
        result.cancelled++
      } else {
        result.skipped++
      }
      continue
    }

    if (!checkIn) { result.skipped++; continue }
    const checkOut = isYmd(r.check_out) && r.check_out > checkIn
      ? r.check_out
      : new Date(new Date(checkIn).getTime() + 86400000).toISOString().slice(0, 10)
    const roomName = cleanRoomName(r.room_name)
    const propertyId = matchProperty(r.room_name, props)
    const guestName = (r.guest_name ?? '').trim() || null
    const price = typeof r.total_price === 'number' && r.total_price > 0 ? r.total_price : null
    const guests = typeof r.num_guests === 'number' && r.num_guests > 0 ? r.num_guests : null

    // 既有訂單 → 合併（connector 為此 OTA 訂單的權威來源）
    if (existing) {
      const patch: Record<string, unknown> = {}
      // 連接器有真實姓名、且既有姓名空白或為佔位（如 email 來的「待補充」）→ 補上。
      // 不用 isBookingFilled（它把任何非 ical 來源都當已填，會擋掉 email 的待補充）。
      if (guestName && !hasRealGuestName(existing)) patch.guest_name = guestName
      if (propertyId && !existing.property_id) patch.property_id = propertyId
      if (price != null && existing.total_price == null) patch.total_price = price
      if (guests != null && (existing.num_guests == null || existing.num_guests <= 1)) patch.num_guests = guests
      // 連接器看到確認即為確認：若既有被（email 等）標成取消，還原為確認並重新占房。
      // 例外：Agoda 列表 API 不帶取消狀態（已取消訂單仍出現在列表且無標記），所以連接器
      // 對 Agoda 的「confirmed」不可信，絕不可用它去還原 iCal/Email/人工標的取消（否則已取消
      // 的 Agoda 訂單每次重抓都被還原佔房）。Agoda 取消一律以 iCal/Email/人工為準。
      if (existing.status === 'cancelled' && platform !== 'agoda') patch.status = 'confirmed'
      // connector 為權威：刷新入住/退房日（修正舊版解析錯誤或其他來源的偏差）
      if (checkIn && existing.check_in !== checkIn) patch.check_in = checkIn
      const co = isYmd(r.check_out) && r.check_out > (checkIn ?? '') ? r.check_out : null
      if (co && existing.check_out !== co) patch.check_out = co
      if (Object.keys(patch).length > 0) {
        const { data: updated } = await admin.from('bookings')
          .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', existing.id)
          .select('id, property_id, guest_name, total_price, num_guests, check_in, check_out, status, platform').single()
        if (updated) await syncDailyRecordForBooking(admin, userId, updated, existing).catch(() => {})
        result.updated++
      } else {
        result.skipped++
      }
      const pid = existing.property_id ?? propertyId
      if (pid) affectedProps.add(pid)
      continue
    }

    // 跨來源互補：沒有同單號既有訂單，但同平台同房源同入住/退房日已有一筆佔位（通常是 iCal，
    // 其 platform_booking_id 是 UID，號碼與連接器訂單號不同，無法用單號比對）→ 併入那筆，
    // 補上真實姓名/金額/訂單號，不另建重複（與 email-sync 補齊 iCal 的做法對稱）。
    if (propertyId) {
      const { data: sameStay } = await admin.from('bookings')
        .select('id, guest_name, total_price, num_guests, status, platform_booking_id, source, check_in, check_out')
        .eq('user_id', userId).eq('platform', platform).eq('property_id', propertyId)
        .eq('check_in', checkIn).eq('check_out', checkOut).neq('status', 'cancelled')
        .order('created_at', { ascending: false }).limit(5)
      const target = (sameStay ?? []).find(b => !hasRealGuestName(b))
      if (target) {
        const patch: Record<string, unknown> = {}
        if (guestName) patch.guest_name = guestName
        if (price != null && target.total_price == null) patch.total_price = price
        if (guests != null && (target.num_guests == null || target.num_guests <= 1)) patch.num_guests = guests
        // 連接器有真實訂單號 → 取代 iCal 的 UID／佔位單號
        if (confId && (!target.platform_booking_id || target.platform_booking_id.includes('@') || target.platform_booking_id.startsWith('ical_')))
          patch.platform_booking_id = confId
        if (Object.keys(patch).length > 0) {
          const { data: updated } = await admin.from('bookings')
            .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', target.id)
            .select('id, property_id, guest_name, total_price, num_guests, check_in, check_out, status, platform').single()
          if (updated) await syncDailyRecordForBooking(admin, userId, updated, target).catch(() => {})
          result.updated++
        } else {
          result.skipped++
        }
        affectedProps.add(propertyId)
        continue
      }
    }

    // 房名沒解析到（房型未定，propertyId=null）時的重複防呆：連接器有時抓到 Agoda 另一組
    // reference 號（與 email 的 booking id 不同），房名/姓名又沒帶，若同平台同起訖已有一筆
    // 已配房、金額相同的真實訂單，這幾乎必是同一張訂單的重複投影 → 跳過不建房型未定，
    // 避免在已滿房的日期憑空多出一筆假佔位（房型未定不佔實際房間但會出現在清單）。
    if (!propertyId && price != null) {
      const { data: sameStayFilled } = await admin.from('bookings')
        .select('id, total_price, property_id')
        .eq('user_id', userId).eq('platform', platform)
        .eq('check_in', checkIn).eq('check_out', checkOut).neq('status', 'cancelled')
      const dup = (sameStayFilled ?? []).find(b => b.property_id && b.total_price != null && Math.abs(Number(b.total_price) - price) < 0.5)
      if (dup) { result.skipped++; continue }
    }

    // 全新訂單 → 建立（房型配不到就留 null「房型未定」，待人工指派或 iCal 對應）
    try {
      const orderId = await findOrCreateOrder(admin, userId, platform, confId, {
        guest_name: guestName, source: 'connector',
      })
      const { data: inserted, error: insErr } = await admin.from('bookings').upsert({
        user_id: userId,
        order_id: orderId,
        property_id: propertyId,
        platform,
        platform_booking_id: confId,
        guest_name: guestName ?? '(待補充)',
        check_in: checkIn,
        check_out: checkOut,
        num_guests: guests ?? 1,
        total_price: price,
        status: 'confirmed',
        source: 'connector',
        raw_data: { source: 'extranet', platform, confirmation_id: confId, room_name: roomName },
      }, { onConflict: 'user_id,platform,platform_booking_id,property_id' })
        .select('id, property_id, guest_name, total_price, num_guests, check_in, check_out, status, platform').single()
      if (insErr) { result.errors.push(`${confId}: ${insErr.message}`); continue }
      if (inserted) await syncDailyRecordForBooking(admin, userId, inserted).catch(() => {})
      if (propertyId) affectedProps.add(propertyId)
      result.created++
    } catch (e) {
      result.errors.push(`${confId}: ${String(e)}`)
    }
  }

  // 收斂跨來源重複（連接器新建的那筆 vs 既有 iCal 佔位，日期重疊 → 保留資料最完整者）。
  for (const pid of affectedProps) {
    await deduplicateBookings(admin, { userId, propertyId: pid }).catch(() => {})
  }

  // 收斂後仍有同房同晚超賣（跨平台真實衝突）→ 立即寄警示信給房主（不自動刪）
  if (affectedProps.size > 0) {
    await detectAndAlertConflicts(admin, userId, [...affectedProps]).catch(() => {})
  }

  // ── 對帳：找出「系統有、平台這次列表已看不到」的訂單，標疑似已取消 ─────────────
  // Agoda 等平台列表 API 不給取消狀態，取消後訂單只是從列表消失，連接器無法分辨「取消」或
  // 「沒抓到」。這裡用連接器手動擷取時送來的「當次完整清單 + 涵蓋日期範圍」對帳：該平台、
  // 來源為 OTA（connector/email）、入住日落在涵蓋範圍內、非取消，但訂單號不在當次清單裡的，
  // 標 ical_missing_since（疑似已取消，日曆黃標＋一鍵釋出），絕不自動刪，避免連接器沒抓全誤殺。
  // 保守條件：涵蓋範圍要有效，且清單至少 1 筆（空清單不對帳，避免整段誤標）。
  const rc: { checked: number; flagged: number; cleared: number } = { checked: 0, flagged: 0, cleared: 0 }
  if (reconcile) {
    const rcPlatform = normalizePlatform(reconcile.platform)
    const ids = Array.isArray(reconcile.confirmation_ids) ? reconcile.confirmation_ids.map(v => String(v)) : []
    const from = isYmd(reconcile.coverage_from) ? reconcile.coverage_from : null
    const to = isYmd(reconcile.coverage_to) ? reconcile.coverage_to : null
    if (rcPlatform && ids.length >= 1 && from && to && from <= to) {
      const idSet = new Set(ids)
      // 只疑「未來」訂房：平台列表（尤其 Agoda）常只顯示即將入住的訂單，入住日到達後就把進行中／
      // 已完成的訂單移出列表，入住中或已退房的客人不在清單是平台正常行為，不是取消，不可誤標。
      const todayYmd = new Date().toISOString().slice(0, 10)
      const rcFrom = from < todayYmd ? todayYmd : from
      const { data: sysRows } = await admin.from('bookings')
        .select('id, platform_booking_id, ical_missing_since')
        .eq('user_id', userId).eq('platform', rcPlatform)
        .in('source', ['connector', 'email'])
        .gte('check_in', rcFrom).lte('check_in', to)
        .neq('status', 'cancelled')
      const rows = sysRows ?? []
      rc.checked = rows.length
      const toFlag = rows.filter(b => b.platform_booking_id && !idSet.has(String(b.platform_booking_id)) && !b.ical_missing_since).map(b => b.id)
      const toClear = rows.filter(b => b.platform_booking_id && idSet.has(String(b.platform_booking_id)) && b.ical_missing_since).map(b => b.id)
      if (toFlag.length) {
        await admin.from('bookings').update({ ical_missing_since: new Date().toISOString() }).in('id', toFlag)
        rc.flagged = toFlag.length
      }
      if (toClear.length) {
        await admin.from('bookings').update({ ical_missing_since: null }).in('id', toClear)
        rc.cleared = toClear.length
      }
    }
  }

  return NextResponse.json({ ...result, reconcile: reconcile ? rc : undefined })
}
