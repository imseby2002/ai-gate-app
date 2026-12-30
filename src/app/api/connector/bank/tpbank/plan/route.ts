// GET /api/connector/bank/tpbank/plan?account=... — 連接器問這次要查 TPBank 哪段日期（Bearer posk_...）
import { NextRequest, NextResponse } from 'next/server'
import { requirePosKey } from '@/lib/pos-daily/fabi'
import { planTpb } from '@/lib/bank/tpbank'

export async function GET(req: NextRequest) {
  const k = await requirePosKey(req)
  if (!k) return NextResponse.json({ error: '連接器金鑰無效或已停用' }, { status: 401 })
  const account = (new URL(req.url).searchParams.get('account') ?? '').replace(/\D/g, '')
  if (!account) return NextResponse.json({ error: '缺少帳號' }, { status: 400 })
  return NextResponse.json(await planTpb(k.admin, k.ownerId, account))
}
