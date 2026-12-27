// GET /api/connector/ivt/plan — FABI 連接器問「IVT 出入庫明細這次要抓哪些日期」（Bearer posk_...）
import { NextRequest, NextResponse } from 'next/server'
import { requirePosKey } from '@/lib/pos-daily/fabi'
import { planIvtDates } from '@/lib/ivt/stock'

export async function GET(req: NextRequest) {
  const k = await requirePosKey(req)
  if (!k) return NextResponse.json({ error: '連接器金鑰無效或已停用' }, { status: 401 })
  const dates = await planIvtDates(k.admin, k.ownerId)
  await k.admin.from('pos_connector_keys').update({ last_seen_at: new Date().toISOString(), ...(k.version ? { connector_version: k.version } : {}) }).eq('id', k.keyId)
  return NextResponse.json({ dates, timezone: 'Asia/Ho_Chi_Minh' })
}
