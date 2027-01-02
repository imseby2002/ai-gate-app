// POST /api/connector/pos/ingest — FABI 連接器送入某一天的門市營收與品項銷量（Bearer posk_...）
// body: { date: 'YYYY-MM-DD', stores: [...sale-summary/stores], items: { [store_uid]: [...sale-summary/items] }, payments?: { brand: [...], stores: { [store_uid]: [...] } } }
import { NextRequest, NextResponse } from 'next/server'
import { ingestDay, requirePosKey } from '@/lib/pos-daily/fabi'

export const maxDuration = 60

export async function POST(req: NextRequest) {
  const k = await requirePosKey(req)
  if (!k) return NextResponse.json({ error: '連接器金鑰無效或已停用' }, { status: 401 })
  const b = await req.json().catch(() => null)
  if (!b || !Array.isArray(b.stores)) return NextResponse.json({ error: '格式錯誤' }, { status: 400 })
  try {
    const r = await ingestDay(k.admin, k.ownerId, String(b.date ?? ''), b.stores, b.items ?? {}, b.payments ?? null)
    await k.admin.from('pos_connector_keys').update({
      last_seen_at: new Date().toISOString(), last_status: `${r.date} 匯入 ${r.stores} 店 / ${r.items} 品項 / ${r.payments} 付款方式`,
    }).eq('id', k.keyId)
    return NextResponse.json({ ok: true, ...r })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await k.admin.from('pos_connector_keys').update({ last_seen_at: new Date().toISOString(), last_status: `失敗：${msg}`.slice(0, 200) }).eq('id', k.keyId)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
