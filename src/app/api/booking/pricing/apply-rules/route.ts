import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getBnbContext } from '@/lib/bnb/context'
import {
  applyCalendarRules, fetchHolidayCalendar, ruleCountries,
  type CalendarDay, type CalendarRule,
} from '@/lib/booking/holidays'

// 定價規則一鍵套用成當日覆蓋價：把「週末／假日／季節」規則算出的每日牌價，
// 直接寫進 room_date_settings.price_override，之後各處直接讀固定價、不必每次重算。
// 只固定靜態規則（applyCalendarRules 僅處理 weekend/holiday/seasonal）；
// 住房率、早鳥／晚鳥、市場跟隨等「依當下訂況或訂房時間而變」的動態規則不固定，
// 仍由實際報價時即時計算，避免把會變動的折扣凍結成死值。
function enumerateDates(from: string, to: string): string[] {
  const start = new Date(`${from}T00:00:00Z`).getTime()
  const end = new Date(`${to}T00:00:00Z`).getTime()
  const out: string[] = []
  if (isNaN(start) || isNaN(end) || end < start) return out
  for (let t = start; t <= end; t += 86400000) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!ctx.canWrite) return NextResponse.json({ error: '檢視者無法修改' }, { status: 403 })

  const body = await req.json().catch(() => ({}))
  const from: string = body.from
  const to: string = body.to
  const propertyIds: string[] | undefined = Array.isArray(body.property_ids) ? body.property_ids : undefined
  const dow: number[] = Array.isArray(body.dow) && body.dow.length ? body.dow : [0, 1, 2, 3, 4, 5, 6]
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(to ?? '') || from > to)
    return NextResponse.json({ error: '日期範圍不正確' }, { status: 400 })

  const dates = enumerateDates(from, to).filter(d => dow.includes(new Date(`${d}T00:00:00Z`).getUTCDay()))
  if (!dates.length) return NextResponse.json({ error: '沒有符合的日期' }, { status: 400 })

  // 只固定「已開動態定價」的房型（沒開的就是基本價，固定沒意義）
  let propQ = supabase.from('properties')
    .select('id, base_price, dynamic_pricing_enabled')
    .eq('user_id', ctx.ownerId).eq('status', 'active').eq('dynamic_pricing_enabled', true)
  if (propertyIds?.length) propQ = propQ.in('id', propertyIds)
  const { data: props } = await propQ
  const properties = (props ?? []) as Array<{ id: string; base_price: number | null; dynamic_pricing_enabled: boolean }>
  if (!properties.length) return NextResponse.json({ error: '沒有已開動態定價的房型' }, { status: 400 })

  const { data: rulesData } = await supabase.from('pricing_rules')
    .select('name, rule_type, adjustment_type, adjustment_value, conditions, priority, property_id, can_stack')
    .eq('user_id', ctx.ownerId).eq('enabled', true)
  const rules = (rulesData ?? []) as unknown as CalendarRule[]

  const { data: bnb } = await supabase.from('bnb_profiles').select('weekend_days').eq('user_id', ctx.ownerId).maybeSingle()
  const weekendSetting = (bnb?.weekend_days as number[] | null) ?? null

  // 假日行事曆（跨到下一年，連假前一晚可能跨年）
  const years = [...new Set([from.slice(0, 4), to.slice(0, 4)])].map(Number)
  years.push(Math.max(...years) + 1)
  const calendars: Record<string, CalendarDay[]> = {}
  for (const country of ruleCountries(rules)) {
    const lists = await Promise.all([...new Set(years)].map(y => fetchHolidayCalendar(country, y)))
    calendars[country] = lists.flat()
  }
  const holidayCache = new Map<CalendarRule, Map<string, string>>()

  // 既有設定：只覆蓋價格，保留關房狀態／押金／加床等欄位
  const { data: existing } = await supabase.from('room_date_settings')
    .select('property_id, date, booking_status, deposit, extra_person_fee, extra_large_bed, extra_small_bed, notes')
    .eq('user_id', ctx.ownerId).gte('date', dates[0]).lte('date', dates[dates.length - 1])
  const exMap = new Map<string, Record<string, unknown>>()
  for (const s of existing ?? []) exMap.set(`${s.property_id}:${s.date}`, s as Record<string, unknown>)

  const rows: Record<string, unknown>[] = []
  for (const p of properties) {
    const basePrice = p.base_price
    if (basePrice == null) continue
    for (const date of dates) {
      const price = applyCalendarRules(basePrice, rules, date, p.id, calendars, holidayCache, weekendSetting).price
      const ex = exMap.get(`${p.id}:${date}`)
      rows.push({
        user_id: ctx.ownerId,
        property_id: p.id,
        date,
        booking_status: (ex?.booking_status as string) ?? 'open',
        price_override: price,
        deposit: (ex?.deposit as number | null) ?? null,
        extra_person_fee: (ex?.extra_person_fee as number | null) ?? null,
        extra_large_bed: (ex?.extra_large_bed as number | null) ?? null,
        extra_small_bed: (ex?.extra_small_bed as number | null) ?? null,
        notes: (ex?.notes as string | null) ?? null,
        updated_at: new Date().toISOString(),
      })
    }
  }
  if (!rows.length) return NextResponse.json({ error: '房型未設定基本價，無法套用' }, { status: 400 })

  const { error } = await supabase.from('room_date_settings')
    .upsert(rows, { onConflict: 'user_id,property_id,date' })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({ ok: true, applied: rows.length, days: dates.length, props: properties.length })
}
