// GET /api/finance/bank?from=YYYY-MM-DD&to=YYYY-MM-DD — TPBank 網銀收支（連接器同步的交易明細、繳費紀錄）
import { NextRequest, NextResponse } from 'next/server'
import { getUnitContextAny } from '@/lib/auth/unit-access'
import { vnDate } from '@/lib/pos-daily/fabi'

const DATE = /^\d{4}-\d{2}-\d{2}$/

export async function GET(req: NextRequest) {
  const c = await getUnitContextAny(['finance'])
  if (!c.ok) return NextResponse.json({ error: c.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: c.status })
  const sp = new URL(req.url).searchParams
  const to = DATE.test(sp.get('to') ?? '') ? String(sp.get('to')) : vnDate()
  const from = DATE.test(sp.get('from') ?? '') ? String(sp.get('from')) : `${to.slice(0, 8)}01`

  const txns: Record<string, unknown>[] = []
  for (let off = 0; off < 50000; off += 1000) {
    const r = await c.admin.from('bank_tpb_txns')
      .select('account_no, entry_no, txn_at, value_date, debit, credit, balance, description, transaction_code, counter_account, counter_owner, counter_bank')
      .eq('owner_id', c.ownerId).gte('value_date', from).lte('value_date', to)
      .order('txn_at', { ascending: false }).order('entry_no', { ascending: false }).range(off, off + 999)
    if (r.error) return NextResponse.json({ error: r.error.message }, { status: 500 })
    txns.push(...(r.data ?? []))
    if (!r.data || r.data.length < 1000) break
  }
  const [bills, sync] = await Promise.all([
    c.admin.from('bank_tpb_bills')
      .select('request_id, transaction_code, request_type, amount, status, creditor_name, customer_code, category_id, maker, checkers, make_time, approval_time')
      .eq('owner_id', c.ownerId).gte('make_time', `${from}T00:00:00+07:00`).lte('make_time', `${to}T23:59:59.999+07:00`)
      .order('make_time', { ascending: false }).limit(2000),
    c.admin.from('bank_tpb_sync').select('account_no, synced_from, synced_to, last_sync_at').eq('owner_id', c.ownerId),
  ])
  if (bills.error || sync.error) return NextResponse.json({ error: (bills.error || sync.error)!.message }, { status: 500 })
  return NextResponse.json({ from, to, txns, bills: bills.data ?? [], sync: sync.data ?? [] })
}
