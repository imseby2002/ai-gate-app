// GET /api/connector/pos/plan — FABI 連接器問「這次要抓哪些日期」（Bearer posk_...）
import { NextRequest, NextResponse } from 'next/server'
import { planDates, requirePosKey } from '@/lib/pos-daily/fabi'

export async function GET(req: NextRequest) {
  const k = await requirePosKey(req)
  if (!k) return NextResponse.json({ error: '連接器金鑰無效或已停用' }, { status: 401 })
  const dates = await planDates(k.admin, k.ownerId)
  await k.admin.from('pos_connector_keys').update({ last_seen_at: new Date().toISOString(), ...(k.version ? { connector_version: k.version } : {}) }).eq('id', k.keyId)
  return NextResponse.json({ dates, timezone: 'Asia/Ho_Chi_Minh' })
}
