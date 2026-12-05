import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

// 公開：給定入住/退房日期，回傳該區間「可訂」的房型 id 清單（日期優先訂房模式用）。
// 以 slug 綁定 host；不帶日期則回傳空陣列，避免被當作房型枚舉。
export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const url = new URL(req.url)
  const checkIn = url.searchParams.get('check_in')
  const checkOut = url.searchParams.get('check_out')
  if (!checkIn || !checkOut || checkOut <= checkIn) return NextResponse.json({ available: [] })

  const admin = createAdminClient()
  const { data: profile } = await admin.from('bnb_profiles').select('user_id').eq('slug', slug).single()
  if (!profile) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const { data: properties } = await admin
    .from('properties').select('id')
    .eq('user_id', profile.user_id).eq('status', 'active')
  const ids = (properties ?? []).map(p => p.id as string)
  if (ids.length === 0) return NextResponse.json({ available: [] })

  // 任一房型在 [checkIn, checkOut) 內若有任何一夜被佔用（公開訂房 / 系統訂房 / 封鎖）即不可訂。
  const [{ data: pub }, { data: main }, { data: blocked }] = await Promise.all([
    admin.from('public_bookings').select('property_id, check_in, check_out')
      .eq('host_user_id', profile.user_id).in('property_id', ids)
      .in('status', ['pending', 'confirmed']).lt('check_in', checkOut).gt('check_out', checkIn),
    admin.from('bookings').select('property_id, check_in, check_out')
      .eq('user_id', profile.user_id).in('property_id', ids)
      .in('status', ['pending', 'confirmed']).lt('check_in', checkOut).gt('check_out', checkIn),
    admin.from('blocked_dates').select('property_id, date')
      .eq('user_id', profile.user_id).in('property_id', ids)
      .gte('date', checkIn).lt('date', checkOut),
  ])

  const taken = new Set<string>()
  for (const b of pub ?? []) taken.add(b.property_id as string)
  for (const b of main ?? []) taken.add(b.property_id as string)
  for (const b of blocked ?? []) taken.add(b.property_id as string)

  return NextResponse.json({ available: ids.filter(id => !taken.has(id)) })
}
