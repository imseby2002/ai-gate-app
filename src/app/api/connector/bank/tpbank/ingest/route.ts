// POST /api/connector/bank/tpbank/ingest — 連接器分批送入 TPBank 交易明細與繳費紀錄（Bearer posk_...）
// body: { account, from, to, final, transactions: [...casaHisoryList], bills: [...approvals], summary }
import { NextRequest, NextResponse } from 'next/server'
import { requirePosKey } from '@/lib/pos-daily/fabi'
import { ingestTpb } from '@/lib/bank/tpbank'

export const maxDuration = 60
const DATE = /^\d{4}-\d{2}-\d{2}$/

export async function POST(req: NextRequest) {
  const k = await requirePosKey(req)
  if (!k) return NextResponse.json({ error: '連接器金鑰無效或已停用' }, { status: 401 })
  const b = await req.json().catch(() => null)
  const account = String(b?.account ?? '').replace(/\D/g, '')
  if (!b || !account || !DATE.test(b.from ?? '') || !DATE.test(b.to ?? '')) return NextResponse.json({ error: '格式錯誤' }, { status: 400 })
  try {
    const r = await ingestTpb(k.admin, k.ownerId, {
      account, from: b.from, to: b.to, final: !!b.final,
      transactions: Array.isArray(b.transactions) ? b.transactions : [], bills: Array.isArray(b.bills) ? b.bills : [], summary: b.summary ?? null,
    })
    if (b.final) await k.admin.from('pos_connector_keys').update({ last_seen_at: new Date().toISOString(), last_status: `TPBank ${b.from}～${b.to} 同步完成` }).eq('id', k.keyId)
    return NextResponse.json({ ok: true, ...r })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await k.admin.from('pos_connector_keys').update({ last_seen_at: new Date().toISOString(), last_status: `TPBank 同步失敗：${msg}`.slice(0, 200) }).eq('id', k.keyId)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
