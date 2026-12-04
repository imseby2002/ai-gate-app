import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getBnbContext } from '@/lib/bnb/context'
import { computeStayPrice } from '@/lib/booking/pricing'

// 指定日期各房型的「當日牌價」：base_price 疊加週末／假日／季節／住房率等日曆規則，
// 但不含早鳥／晚鳥等促銷折扣（牌價用 skipPromotionalDiscounts）。給日曆右側房價欄用，
// 讓週末/假日顯示正確價格，而不是永遠顯示基礎房價。
export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const date = req.nextUrl.searchParams.get('date')
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: 'date 必填 (YYYY-MM-DD)' }, { status: 400 })
  const next = new Date(new Date(`${date}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10)

  const { data: props } = await supabase
    .from('properties').select('id').eq('user_id', ctx.ownerId).eq('status', 'active')

  const prices: Record<string, number> = {}
  await Promise.all((props ?? []).map(async (p: { id: string }) => {
    // guests=1 保證不觸發加人費；只要當晚牌價（basePerNight，不含促銷）
    const q = await computeStayPrice(supabase, ctx.ownerId, p.id, date, next, 1, 0, { skipPromotionalDiscounts: true }).catch(() => null)
    if (q && q.basePerNight[0]) prices[p.id] = q.basePerNight[0].amount
  }))

  return NextResponse.json({ date, prices })
}
