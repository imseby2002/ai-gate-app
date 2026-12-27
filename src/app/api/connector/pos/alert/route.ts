// POST /api/connector/pos/alert — 連接器回報登入失敗（Bearer posk_...），由主 app 透過 LINE 手機中繼通知
// body: { kind: 'fabi_login' | 'ivt_login', message }
import { NextRequest, NextResponse } from 'next/server'
import { requirePosKey } from '@/lib/pos-daily/fabi'
import { sendConnectorAlert } from '@/lib/pos-daily/alert'

export async function POST(req: NextRequest) {
  const k = await requirePosKey(req)
  if (!k) return NextResponse.json({ error: '連接器金鑰無效或已停用' }, { status: 401 })
  const b = await req.json().catch(() => ({}))
  const kind = b.kind === 'ivt_login' ? 'ivt_login' : b.kind === 'fabi_login' ? 'fabi_login' : null
  if (!kind) return NextResponse.json({ error: '通知類型錯誤' }, { status: 400 })
  const r = await sendConnectorAlert(k.admin, k.ownerId, kind, String(b.message ?? ''))
  return NextResponse.json(r)
}
