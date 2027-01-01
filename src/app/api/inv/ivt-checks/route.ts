import { NextRequest, NextResponse } from 'next/server'
import { getUnitContextAny } from '@/lib/auth/unit-access'
import { lossRanking, transferReconcile } from '@/lib/ivt/checks'

export const maxDuration = 60

// GET /api/inv/ivt-checks?year=2026&month=12 → { losses, transfers }
//   losses：報廢／盤虧排行（各門市、各原料）；transfers：調撥出貨 vs 收貨對帳
export async function GET(req: NextRequest) {
  const ctx = await getUnitContextAny(['audit', 'store', 'finance'])
  if (!ctx.ok) return NextResponse.json({ error: ctx.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: ctx.status })
  const sp = new URL(req.url).searchParams
  const now = new Date(Date.now() + 7 * 3600_000)
  const year = parseInt(sp.get('year') ?? '') || now.getUTCFullYear()
  const month = parseInt(sp.get('month') ?? '') || now.getUTCMonth() + 1
  if (month < 1 || month > 12) return NextResponse.json({ error: 'month 不正確' }, { status: 400 })
  const today = now.toISOString().slice(0, 10)
  try {
    const [losses, transfers] = await Promise.all([
      lossRanking(ctx.admin, ctx.ownerId, year, month, ctx.storeCodes ?? null),
      transferReconcile(ctx.admin, ctx.ownerId, year, month, ctx.storeCodes ?? null, today),
    ])
    return NextResponse.json({ year, month, losses, transfers })
  } catch (e) {
    console.error('[inv/ivt-checks] failed:', e)
    return NextResponse.json({ error: '讀取 IVT 資料失敗' }, { status: 500 })
  }
}
