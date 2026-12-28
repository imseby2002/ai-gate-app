import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { computeStayPrice } from '@/lib/booking/pricing'
import { confirmPublicBooking } from '@/lib/booking/public-booking-confirm'
import { availablePaymentMethods } from '@/lib/booking/payment'
import { checkTraiwanConflict } from '@/lib/booking/traiwan-availability'

type Admin = ReturnType<typeof createAdminClient>

// Fixed-window rate check via the shared DB RPC. Fails open on error.
async function rateOk(admin: Admin, bucket: string, limit: number, windowSec: number): Promise<boolean> {
  try {
    const { data, error } = await admin.rpc('check_cs_rate_limit', {
      p_bucket: bucket, p_limit: limit, p_window_seconds: windowSec,
    })
    if (error) return true
    return data !== false
  } catch {
    return true
  }
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const admin = createAdminClient()

  const { data: profile } = await admin.from('bnb_profiles').select('*').eq('slug', slug).single()
  if (!profile) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const { data: properties } = await admin
    .from('properties').select('*')
    .eq('user_id', profile.user_id).eq('status', 'active')

  return NextResponse.json({ profile, properties: properties ?? [] })
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const admin = createAdminClient()

  // Public, unauthenticated endpoint → rate limit per IP and per host (slug),
  // so it can't be used to flood pending bookings (inventory lockout) or abuse promos.
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || req.headers.get('x-real-ip') || 'unknown'
  const [okIp, okSlug] = await Promise.all([
    rateOk(admin, `book:ip:${ip}`, 10, 60),
    rateOk(admin, `book:slug:${slug}`, 60, 60),
  ])
  if (!okIp || !okSlug) {
    return NextResponse.json({ error: '請求過於頻繁，請稍後再試' }, { status: 429 })
  }

  const { data: profile } = await admin.from('bnb_profiles').select('user_id, auto_confirm_bookings, payment_methods, bank_transfer').eq('slug', slug).single()
  if (!profile) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const body = await req.json()
  const { check_in, check_out, property_id, guest_name, guest_email, guest_phone,
          num_guests, extra_beds, promo_code, notes, payment_method } = body

  // 付款方式只接受民宿有開放的選項；沒傳或不合法就用第一個開放的方式
  const allowedMethods: string[] = availablePaymentMethods(profile.payment_methods, profile.bank_transfer)
  const payMethod = allowedMethods.includes(payment_method) ? payment_method : allowedMethods[0]

  if (!check_in || !check_out || !guest_name || !guest_email) {
    return NextResponse.json({ error: '請填寫必填欄位' }, { status: 400 })
  }
  // 一律要求指定房型：沒有房型就無法檢查空房，會造成全滿仍可訂（房型未定）
  if (!property_id) {
    return NextResponse.json({ error: '請選擇房型' }, { status: 400 })
  }
  if (new Date(check_out) <= new Date(check_in)) {
    return NextResponse.json({ error: '退房日期必須晚於入住日期' }, { status: 400 })
  }

  const guests = Number(num_guests) > 0 ? Number(num_guests) : 1
  const beds = Math.max(0, Number(extra_beds) || 0)
  const nights = Math.max(1, Math.round(
    (new Date(check_out).getTime() - new Date(check_in).getTime()) / 86400000
  ))

  // Pricing — authoritative server-side engine (每日價 + 規則 + 加人費 + 加床費)
  let totalPrice: number | null = null
  let promoDiscount: number | null = null
  if (property_id) {
    const quote = await computeStayPrice(admin, profile.user_id, property_id, check_in, check_out, guests, beds)
    if (quote) totalPrice = quote.total
  }

  // 加床沒有獨立欄位（避免異動公開訂房的資料庫函式），先併進備註讓民宿主看得到
  const notesWithBeds = beds > 0 ? `${notes ? `${notes}\n` : ''}加床 x${beds}` : notes

  // Validate promo (server-side). used_count is incremented only when the host
  // CONFIRMS the booking (see public-bookings PUT), so spamming pending bookings
  // can no longer exhaust a promo code.
  if (promo_code && totalPrice) {
    const { data: promo } = await admin.from('promo_codes')
      .select('*').eq('user_id', profile.user_id).eq('code', promo_code.toUpperCase()).eq('enabled', true).single()
    if (promo) {
      const now = new Date().toISOString().slice(0, 10)
      const valid = (!promo.valid_from || promo.valid_from <= now)
        && (!promo.valid_to || promo.valid_to >= now)
        && (!promo.max_uses || promo.used_count < promo.max_uses)
        && nights >= (promo.min_nights ?? 1)
        && (!promo.min_amount || totalPrice >= promo.min_amount)
      if (valid) {
        promoDiscount = promo.type === 'percent'
          ? Math.round(totalPrice * promo.value / 100)
          : Math.min(promo.value, totalPrice)
        totalPrice = Math.max(0, totalPrice - promoDiscount)
      }
    }
  }

  if (payMethod === 'card' && !(Math.round(Number(totalPrice) || 0) >= 1)) {
    return NextResponse.json({ error: '此房型目前無法線上刷卡，請選擇其他付款方式' }, { status: 400 })
  }

  // 下訂即時查：本地 bookings 可能還沒同步到最新 OTA 單，查 TRAIWAN 擋跨通路超賣。
  // 查不到（無 session/逾時）一律放行，不因基礎設施問題擋真客人（fail-open）。
  try {
    const { data: prop } = await admin.from('properties').select('name').eq('id', property_id).single()
    if (prop?.name) {
      const tw = await checkTraiwanConflict(admin, {
        userId: profile.user_id, propertyName: prop.name, checkIn: check_in, checkOut: check_out,
      })
      if (tw.conflict) return NextResponse.json({ error: '該房型在所選日期已被預訂' }, { status: 409 })
    }
  } catch { /* 即時查異常不擋客人 */ }

  // Atomic availability-check + insert (advisory-locked per property → no double booking)
  const { data: booking, error } = await admin.rpc('create_public_booking', {
    p_host_user_id: profile.user_id,
    p_property_id: property_id || null,
    p_check_in: check_in,
    p_check_out: check_out,
    p_guest_name: guest_name,
    p_guest_email: guest_email,
    p_guest_phone: guest_phone || null,
    p_num_guests: guests,
    p_total_price: totalPrice,
    p_promo_code: promo_code?.toUpperCase() || null,
    p_promo_discount: promoDiscount,
    p_notes: notesWithBeds || null,
  })

  if (error) {
    if (error.message?.includes('DATE_CONFLICT')) {
      return NextResponse.json({ error: '該房型在所選日期已被預訂' }, { status: 409 })
    }
    if (error.message?.includes('INVALID_DATES')) {
      return NextResponse.json({ error: '日期區間不正確' }, { status: 400 })
    }
    return NextResponse.json({ error: '訂房失敗，請稍後再試' }, { status: 500 })
  }

  // create_public_booking 固定寫入 on_arrival，這裡補上旅客選的付款方式
  if (payMethod !== 'on_arrival') {
    await admin.from('public_bookings').update({ payment_method: payMethod }).eq('id', booking.id)
    booking.payment_method = payMethod
  }

  // 民宿主開啟「自動確認」時，旅客送出後立即轉正式訂單，不用等人工按確認
  // 信用卡要等綠界通知付款成功才自動確認（見 /api/book/ecpay-return）
  if (profile.auto_confirm_bookings && payMethod !== 'card') {
    const result = await confirmPublicBooking(admin, profile.user_id, booking.id)
    if (result.ok) return NextResponse.json({ booking: { ...booking, status: 'confirmed', converted_booking_id: result.booking_id } })
    // 自動確認失敗（例如寄信服務異常）仍保留這筆 pending 申請，讓民宿主可以手動確認，不讓旅客的申請憑空消失
  }

  return NextResponse.json({ booking })
}
