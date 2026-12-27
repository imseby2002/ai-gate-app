// TRAIWAN 訂單寫入 bookings 的共用邏輯。
// 兩條路共用：scripts/traiwan（全自動 GitHub Action，直接用 service key）與
// /api/connector/traiwan/ingest（瀏覽器連接器，人工登入後台後推送）。
//
// 設計：以「通路訂單編號」優先對帳既有 OTA 訂單（email/ical/connector 匯入者）→ 只補齊缺欄位，
// 不重建；第三方通路（Agoda/Trip 後台看不到）或純後台直客 → 新增，供客服看到完整資料。
import type { SupabaseClient } from '@supabase/supabase-js'
import { findOrCreateOrder } from './orders'

export interface TraiwanRecord {
  traiwan_order: string            // TRAIWAN 內部訂單 id（必填，去重備援）
  channel_id?: string              // 通路訂單編號（OTA 單號，對帳用）
  room_name?: string               // TRAIWAN 房型名（兩邊名稱可能不同，用關鍵字對應）
  guest_name?: string
  guest_phone?: string
  source?: string                  // TRAIWAN 原始來源字串（AGODA/BOOKING/CTRIP/TRAIWAN_CHANNEL/BACK_END…）
  platform?: string                // 可預先對應；未給則由 source 推導
  room_price?: number | null
  num_guests?: number | null
  special?: string                 // 特殊需求／備註
  check_in: string                 // YYYY-MM-DD
  check_out: string                // YYYY-MM-DD
}

const isYmd = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)

// TRAIWAN 訂單來源 → 本系統 platform
export function mapTraiwanPlatform(src: string | undefined): string {
  const s = (src || '').toUpperCase()
  if (s === 'AGODA') return 'agoda'
  if (s === 'BOOKING') return 'booking_com'
  if (s === 'EXPEDIA') return 'expedia'
  if (s === 'ASIAYO') return 'asiayo'
  if (s === 'AIRBNB') return 'airbnb'
  if (s === 'CTRIP' || s === 'CTRIP_CM' || s === 'DLT') return 'trip_com'
  if (s === 'TRAIWAN_CHANNEL') return 'traiwan_channel'
  if (s === 'OFFICIAL_WEBSITE' || s === 'BACK_END' || s === 'TRAIWAN') return 'direct'
  return 'other'
}

// TRAIWAN 房型名 → 本系統 property（關鍵字對應，兩邊名稱不完全相同）
export function traiwanRoomKeyword(name: string | undefined): string | null {
  const n = name || ''
  if (n.includes('龜山')) return '龜山'
  if (n.includes('蘭博')) return '蘭博'
  if (n.includes('海景')) return '海景'
  if (n.includes('山景') || n.includes('雪山')) return '山景'
  if (n.includes('露臺') || n.includes('露台')) return '露臺'
  return null
}

export interface UpsertResult { created: number; updated: number; skipped: number; errors: string[] }

export async function upsertTraiwanBookings(
  admin: SupabaseClient, userId: string, records: TraiwanRecord[],
): Promise<UpsertResult> {
  const result: UpsertResult = { created: 0, updated: 0, skipped: 0, errors: [] }

  const { data: props } = await admin.from('properties')
    .select('id, name').eq('user_id', userId).eq('status', 'active')
  const properties = (props ?? []) as Array<{ id: string; name: string }>
  const propByKeyword = (kw: string) => properties.find(p => p.name.includes(kw))?.id ?? null

  for (const r of records) {
    if (!r.traiwan_order || !isYmd(r.check_in) || !isYmd(r.check_out) || r.check_out <= r.check_in) {
      result.skipped++; continue
    }
    const platform = r.platform || mapTraiwanPlatform(r.source)
    const kw = traiwanRoomKeyword(r.room_name)
    const propertyId = kw ? propByKeyword(kw) : null
    // 多房一張訂單：confId 以房型區分，避免同單多房共用同一 id 互相覆蓋
    const roomTag = kw || (r.room_name ? r.room_name.replace(/\s+/g, '').slice(0, 16) : 'x')
    const confId = r.channel_id ? `${r.channel_id}` : `traiwan_${r.traiwan_order}_${roomTag}`
    // 訂單層 id：同一張 TRAIWAN 訂單（不分幾間房）共用一個 booking_orders，
    // 通路號優先，沒有才退回 traiwan 訂單 id（訂單層，不帶房型）
    const orderConfId = r.channel_id ? `${r.channel_id}` : `traiwan_${r.traiwan_order}`
    // 找到/建立訂單父層（詳情頁的「訂單資訊／旅客資訊」是讀 booking_orders）
    const ensureOrderId = () => findOrCreateOrder(admin, userId, platform, orderConfId, {
      guest_name: r.guest_name || null,
      guest_phone: r.guest_phone || null,
      special_requests: r.special || null,
      source: 'traiwan',
    })

    // 既有同通路訂單（同房）→ 補齊缺的欄位，不重建
    let existing: { id: string; num_guests: number | null; guest_phone: string | null; total_price: number | null; notes: string | null; platform_booking_id: string | null; order_id: string | null } | null = null
    if (r.channel_id) {
      let q = admin.from('bookings')
        .select('id, num_guests, guest_phone, total_price, notes, platform_booking_id, order_id')
        .eq('user_id', userId).eq('platform', platform).eq('platform_booking_id', r.channel_id)
        .neq('status', 'cancelled')
      if (propertyId) q = q.eq('property_id', propertyId)
      const { data } = await q.limit(1)
      existing = data?.[0] ?? null
    }
    // 既有同一張 traiwan 訂單同一房（以 訂單id＋房型 對應，多房不混）
    if (!existing) {
      let q = admin.from('bookings')
        .select('id, num_guests, guest_phone, total_price, notes, platform_booking_id, order_id')
        .eq('user_id', userId).eq('source', 'traiwan')
        .eq('raw_data->>traiwan_order', r.traiwan_order)
      if (propertyId) q = q.eq('property_id', propertyId)
      else q = q.eq('platform_booking_id', confId)
      const { data } = await q.limit(1)
      existing = data?.[0] ?? null
    }
    // 字序無關正規化：拆成英數單詞/中文單字後排序再接合，讓「玉華胡」=「胡玉華」、「XIE JIACHUN」=「JIACHUN XIE」
    const norm = (s: string) => ((s.toUpperCase().match(/[A-Z0-9]+|[\u4e00-\u9fff]/g) ?? []).sort().join(''))
    // 殘單防復活：系統已有「同房＋相同日期＋同名」的已取消單 → TRAIWAN 尚未同步取消的 OTA 殘單，跳過不新增
    if (!existing && propertyId && r.guest_name) {
      const want = norm(r.guest_name)
      const { data: cxl } = await admin.from('bookings')
        .select('guest_name')
        .eq('user_id', userId).eq('property_id', propertyId)
        .eq('check_in', r.check_in).eq('check_out', r.check_out)
        .eq('status', 'cancelled')
      if ((cxl ?? []).some((c: { guest_name: string | null }) => c.guest_name != null && norm(c.guest_name) === want)) {
        result.skipped++; continue
      }
    }
    // 通路號抓不到時的防重：同房＋完全相同日期＋姓名正規化相同的既有非 traiwan 有效單 → 視為同一筆，補欄位不新增
    if (!existing && propertyId && r.guest_name) {
      const want = norm(r.guest_name)
      const { data: cands } = await admin.from('bookings')
        .select('id, num_guests, guest_phone, total_price, notes, guest_name, platform_booking_id, order_id')
        .eq('user_id', userId).eq('property_id', propertyId)
        .eq('check_in', r.check_in).eq('check_out', r.check_out)
        .neq('status', 'cancelled').neq('source', 'traiwan')
      const hit = (cands ?? []).find((c: { guest_name: string | null }) => c.guest_name != null && norm(c.guest_name) === want)
      if (hit) { const { guest_name: _g, ...rest } = hit as Record<string, unknown>; existing = rest as typeof existing }
    }

    if (existing) {
      const patch: Record<string, unknown> = {}
      // 人數/總價：TRAIWAN 為準，抓到新值且與現存不同就更正（修正先前因詳情抓取失敗而存成預設 1、
      // 或只存單晚價的舊資料；null 時不覆蓋，保留現值）
      if (r.num_guests != null && r.num_guests !== existing.num_guests) patch.num_guests = r.num_guests
      if (r.guest_phone && !existing.guest_phone) patch.guest_phone = r.guest_phone
      if (r.room_price != null && Number(existing.total_price) !== r.room_price) patch.total_price = r.room_price
      if (r.special && !(existing.notes || '').includes(r.special)) {
        patch.notes = `${existing.notes ? existing.notes + ' ' : ''}[TRAIWAN特殊需求] ${r.special}`
      }
      // 升級訂單號碼：既有單若還是 traiwan_order 佔位、而這次抓到真正通路訂單編號 → 改存通路號（訂單號碼顯示正確）
      if (r.channel_id && (existing.platform_booking_id ?? '').startsWith('traiwan_')) {
        patch.platform_booking_id = r.channel_id
      }
      // 補掛訂單父層：舊資料 order_id 為空會讓詳情頁顯示「找不到訂單資料」，補建並掛上
      if (!existing.order_id) {
        try { patch.order_id = await ensureOrderId() } catch (e) { result.errors.push(`訂單父層 ${orderConfId}：${(e as Error).message}`) }
      }
      if (Object.keys(patch).length) {
        patch.updated_at = new Date().toISOString()
        const { error } = await admin.from('bookings').update(patch).eq('id', existing.id)
        if (error) result.errors.push(`更新 ${confId}：${error.message}`)
        else result.updated++
      } else result.skipped++
      continue
    }

    let orderId: string | null = null
    try { orderId = await ensureOrderId() } catch (e) { result.errors.push(`訂單父層 ${orderConfId}：${(e as Error).message}`) }

    const { error } = await admin.from('bookings').insert({
      user_id: userId,
      order_id: orderId,
      property_id: propertyId,
      platform,
      platform_booking_id: confId,
      guest_name: r.guest_name || '(待補充)',
      guest_phone: r.guest_phone || null,
      check_in: r.check_in,
      check_out: r.check_out,
      // num_guests 為 NOT NULL（預設 1）：詳情未抓到人數時用 1，不可塞 null
      num_guests: r.num_guests ?? 1,
      total_price: r.room_price ?? null,
      status: 'confirmed',
      source: 'traiwan',
      notes: [
        !propertyId ? `【房型未定】TRAIWAN房型「${r.room_name || '未指定'}」` : null,
        r.special ? `特殊需求：${r.special}` : null,
        r.source ? `來源：${r.source}` : null,
      ].filter(Boolean).join('；') || null,
      raw_data: { traiwan_order: r.traiwan_order, channel_id: r.channel_id ?? null, room_name: r.room_name ?? null, source: r.source ?? null },
    })
    if (error) result.errors.push(`新增 ${confId}：${error.message}`)
    else result.created++
  }
  return result
}
