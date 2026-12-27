// POST /api/connector/ivt/ingest — FABI 連接器分批送入 IVT 某一天某方向的出入庫逐筆明細（Bearer posk_...）
// body: { date: 'YYYY-MM-DD', direction: 'out' | 'in', part: 0..parts-1, parts, expected, received（之前各批累計筆數）, rows: [...IVT 明細] }
import { NextRequest, NextResponse } from 'next/server'
import { requirePosKey } from '@/lib/pos-daily/fabi'
import { ingestIvtPart } from '@/lib/ivt/stock'

export const maxDuration = 60

export async function POST(req: NextRequest) {
  const k = await requirePosKey(req)
  if (!k) return NextResponse.json({ error: '連接器金鑰無效或已停用' }, { status: 401 })
  const b = await req.json().catch(() => null)
  if (!b || !Array.isArray(b.rows)) return NextResponse.json({ error: '格式錯誤' }, { status: 400 })
  const label = `IVT ${b.date} ${b.direction === 'in' ? '入庫' : '出庫'}`
  try {
    const r = await ingestIvtPart(k.admin, k.ownerId, {
      date: String(b.date ?? ''), direction: b.direction, part: Number(b.part), parts: Number(b.parts), expected: b.expected ?? null, received: Number(b.received) || 0, rows: b.rows,
    })
    if (r.total !== null) {
      await k.admin.from('pos_connector_keys').update({ last_seen_at: new Date().toISOString(), last_status: `${label} 匯入 ${r.total} 筆` }).eq('id', k.keyId)
    }
    return NextResponse.json({ ok: true, ...r })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await k.admin.from('pos_connector_keys').update({ last_seen_at: new Date().toISOString(), last_status: `${label} 失敗：${msg}`.slice(0, 200) }).eq('id', k.keyId)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
