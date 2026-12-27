// POST /api/connector/ivt/archive?date=YYYY-MM-DD&direction=out|in&idx=0&total=1&rows=N — FABI 連接器送入 IVT 某一天某方向的
// 完整逐筆 CSV（gzip，body 為原始位元組），存到系統 Google Drive（Bearer posk_...）
import { NextRequest, NextResponse } from 'next/server'
import { requirePosKey } from '@/lib/pos-daily/fabi'
import { archiveIvtFile } from '@/lib/ivt/stock'

export const maxDuration = 60

export async function POST(req: NextRequest) {
  const k = await requirePosKey(req)
  if (!k) return NextResponse.json({ error: '連接器金鑰無效或已停用' }, { status: 401 })
  const q = req.nextUrl.searchParams
  const direction = q.get('direction') === 'in' ? 'in' : q.get('direction') === 'out' ? 'out' : null
  if (!direction) return NextResponse.json({ error: '方向錯誤' }, { status: 400 })
  const data = Buffer.from(await req.arrayBuffer())
  try {
    const r = await archiveIvtFile(k.admin, k.ownerId, {
      date: String(q.get('date') ?? ''), direction, idx: Number(q.get('idx')), total: Number(q.get('total')), rows: Number(q.get('rows')) || 0, data,
    })
    return NextResponse.json({ ok: true, ...r })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await k.admin.from('pos_connector_keys').update({ last_seen_at: new Date().toISOString(), last_status: `IVT 存檔失敗：${msg}`.slice(0, 200) }).eq('id', k.keyId)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
