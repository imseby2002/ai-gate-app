// IVT 稽核：① 報廢／盤虧排行 ② 總倉（及門市間）調撥 出貨 vs 收貨 對帳
//   資料來源：ivt_stock_lines（IVT 連接器每日同步的出入庫逐筆明細）
//   doc_type 2＝盤點調整（out 盤虧／in 盤盈）、4 out＝報廢（附原因）、3＝調撥（out 出貨單 XNB ↔ in 收貨單 NNB，收貨單 ref_doc_id 指回出貨單）
import type { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>
const TZ = '+07:00'
const PAGE = 1000

interface Line {
  move_date: string; direction: string; doc_type: number; doc_id: string | null; ref_doc_id: string | null; doc_status: string | null
  export_type: string | null; from_warehouse_uid: string | null; from_warehouse_name: string | null; to_warehouse_uid: string | null; to_warehouse_name: string | null
  item_id: string; item_name: string; main_unit_name: string | null; main_unit_qty: number | null; amount_cost: number | null; reason_name: string | null
}

async function loadLines(admin: Admin, ownerId: string, types: number[], from: string, to: string): Promise<Line[]> {
  const out: Line[] = []
  for (let a = 0; ; a += PAGE) {
    const { data, error } = await admin.from('ivt_stock_lines')
      .select('move_date, direction, doc_type, doc_id, ref_doc_id, doc_status, export_type, from_warehouse_uid, from_warehouse_name, to_warehouse_uid, to_warehouse_name, item_id, item_name, main_unit_name, main_unit_qty, amount_cost, reason_name')
      .eq('owner_id', ownerId).in('doc_type', types).gte('move_date', from).lt('move_date', to).order('id').range(a, a + PAGE - 1)
    if (error) throw new Error(error.message)
    out.push(...((data ?? []) as Line[]))
    if (!data || data.length < PAGE) break
  }
  return out
}

async function storeMap(admin: Admin, ownerId: string) {
  const { data } = await admin.from('pos_store_map').select('store_uid, store_code, store_name').eq('owner_id', ownerId).eq('source', 'ivt')
  return new Map((data ?? []).map(r => [r.store_uid as string, { code: (r.store_code as string | null) || null, name: String(r.store_name ?? '') }]))
}

const n = (v: unknown) => Number(v) || 0
const monthRange = (y: number, m: number) => {
  const from = `${y}-${String(m).padStart(2, '0')}-01`
  const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
  return { from, to }
}

export interface LossStore {
  store: string; name: string
  shortage: number; surplus: number; waste: number; net: number   // 金額（成本）
  revenue: number | null; net_pct: number | null                  // 佔 FABI 營收比
  waste_by_reason: Record<string, number>
  top_items: { item_id: string; item_name: string; unit: string; shortage_qty: number; surplus_qty: number; waste_qty: number; net_cost: number }[]
}
export interface LossItem { item_id: string; item_name: string; unit: string; shortage: number; surplus: number; waste: number; net: number; stores: number }

/** ① 報廢、盤虧排行 */
export async function lossRanking(admin: Admin, ownerId: string, year: number, month: number, allowed: string[] | null) {
  const { from, to } = monthRange(year, month)
  const [lines, smap] = await Promise.all([loadLines(admin, ownerId, [2, 4], from, to), storeMap(admin, ownerId)])
  const stores = new Map<string, LossStore & { items: Map<string, LossStore['top_items'][number]> }>()
  const items = new Map<string, LossItem & { storeSet: Set<string> }>()
  const days = new Set<string>()

  for (const l of lines) {
    const isOut = l.direction === 'out'
    if (l.doc_type === 4 && !isOut) continue // 總倉成品入庫，非報廢
    const uid = isOut ? l.from_warehouse_uid : l.to_warehouse_uid
    const wname = (isOut ? l.from_warehouse_name : l.to_warehouse_name) || '?'
    const m = uid ? smap.get(uid) : undefined
    const code = m?.code || wname
    if (allowed && !allowed.includes(code)) continue
    days.add(l.move_date)
    const s = stores.get(code) ?? { store: code, name: wname, shortage: 0, surplus: 0, waste: 0, net: 0, revenue: null, net_pct: null, waste_by_reason: {} as Record<string, number>, top_items: [], items: new Map() }
    stores.set(code, s)
    const it = s.items.get(l.item_id) ?? { item_id: l.item_id, item_name: l.item_name, unit: l.main_unit_name || '', shortage_qty: 0, surplus_qty: 0, waste_qty: 0, net_cost: 0 }
    s.items.set(l.item_id, it)
    const g = items.get(l.item_id) ?? { item_id: l.item_id, item_name: l.item_name, unit: l.main_unit_name || '', shortage: 0, surplus: 0, waste: 0, net: 0, stores: 0, storeSet: new Set() }
    items.set(l.item_id, g)
    const cost = n(l.amount_cost), qty = n(l.main_unit_qty)
    if (l.doc_type === 2 && isOut) { s.shortage += cost; it.shortage_qty += qty; it.net_cost += cost; g.shortage += cost }
    else if (l.doc_type === 2) { s.surplus += cost; it.surplus_qty += qty; it.net_cost -= cost; g.surplus += cost }
    else { s.waste += cost; it.waste_qty += qty; it.net_cost += cost; g.waste += cost; const r = l.reason_name || '—'; s.waste_by_reason[r] = (s.waste_by_reason[r] ?? 0) + cost }
    g.storeSet.add(code)
  }

  // FABI 營收：只取 IVT 有資料的日期，佔比才對得上
  const sortedDays = [...days].sort()
  const revFrom = sortedDays[0] ?? from, revTo = sortedDays[sortedDays.length - 1] ?? from
  const { data: rev } = await admin.from('pos_daily_stores').select('store_code, revenue_net').eq('owner_id', ownerId).gte('sales_date', revFrom).lte('sales_date', revTo)
  const revBy = new Map<string, number>()
  for (const r of rev ?? []) if (r.store_code) revBy.set(r.store_code, (revBy.get(r.store_code) ?? 0) + n(r.revenue_net))

  const storeRows: LossStore[] = [...stores.values()].map(s => {
    const net = s.shortage - s.surplus + s.waste
    const revenue = revBy.get(s.store) ?? null
    const top = [...s.items.values()].filter(i => Math.abs(i.net_cost) > 0.5).sort((a, b) => b.net_cost - a.net_cost).slice(0, 8)
    return { store: s.store, name: s.name, shortage: s.shortage, surplus: s.surplus, waste: s.waste, net, revenue, net_pct: revenue ? (net / revenue) * 100 : null, waste_by_reason: s.waste_by_reason, top_items: top }
  }).sort((a, b) => b.net - a.net)
  const itemRows: LossItem[] = [...items.values()].map(({ storeSet, ...g }) => ({ ...g, net: g.shortage - g.surplus + g.waste, stores: storeSet.size }))
    .filter(i => Math.abs(i.net) > 0.5).sort((a, b) => b.net - a.net).slice(0, 30)
  return { from, to, first_day: sortedDays[0] ?? null, last_day: sortedDays[sortedDays.length - 1] ?? null, stores: storeRows, items: itemRows }
}

export interface TransferDoc {
  doc_id: string; date: string; status: string; type: string
  from: string; to: string; lines: number; cost: number
  received_lines: number; received_date: string | null
  missing: { item_name: string; qty: number; unit: string }[]
  qty_diff: { item_name: string; sent: number; received: number; unit: string }[]
  days_open: number | null
  issue: 'ok' | 'not_received' | 'partial' | 'qty_diff'
}

/** ② 調撥出貨 vs 收貨 對帳（出貨單所在月份；收貨可能落在之後，往後多抓 30 天） */
export async function transferReconcile(admin: Admin, ownerId: string, year: number, month: number, allowed: string[] | null, today: string) {
  const { from, to } = monthRange(year, month)
  const inTo = new Date(Date.parse(`${to}T00:00:00${TZ}`) + 30 * 86400_000).toISOString().slice(0, 10)
  const [outs, ins, smap] = await Promise.all([
    loadLines(admin, ownerId, [3], from, to).then(ls => ls.filter(l => l.direction === 'out')),
    loadLines(admin, ownerId, [3], from, inTo).then(ls => ls.filter(l => l.direction === 'in')),
    storeMap(admin, ownerId),
  ])
  const label = (uid: string | null, name: string | null) => { const m = uid ? smap.get(uid) : undefined; return m?.code ? `${m.code}` : (name || '?') }
  const recv = new Map<string, Map<string, { qty: number; date: string }>>()
  for (const l of ins) {
    if (!l.ref_doc_id) continue
    const m = recv.get(l.ref_doc_id) ?? new Map()
    const r = m.get(l.item_id) ?? { qty: 0, date: l.move_date }
    r.qty += n(l.main_unit_qty); if (l.move_date > r.date) r.date = l.move_date
    m.set(l.item_id, r); recv.set(l.ref_doc_id, m)
  }
  const docs = new Map<string, { head: Line; items: Map<string, { name: string; unit: string; qty: number }>; cost: number }>()
  for (const l of outs) {
    if (!l.doc_id) continue
    const d = docs.get(l.doc_id) ?? { head: l, items: new Map(), cost: 0 }
    const it = d.items.get(l.item_id) ?? { name: l.item_name, unit: l.main_unit_name || '', qty: 0 }
    it.qty += n(l.main_unit_qty); d.items.set(l.item_id, it); d.cost += n(l.amount_cost)
    docs.set(l.doc_id, d)
  }
  const rows: TransferDoc[] = []
  for (const [id, d] of docs) {
    const fromL = label(d.head.from_warehouse_uid, d.head.from_warehouse_name)
    const toL = label(d.head.to_warehouse_uid, d.head.to_warehouse_name)
    if (allowed && !allowed.includes(fromL) && !allowed.includes(toL)) continue
    const r = recv.get(id) ?? new Map()
    const missing: TransferDoc['missing'] = [], diff: TransferDoc['qty_diff'] = []
    let got = 0, lastDate: string | null = null
    for (const [item, it] of d.items) {
      const x = r.get(item)
      if (!x) { missing.push({ item_name: it.name, qty: it.qty, unit: it.unit }); continue }
      got++; if (!lastDate || x.date > lastDate) lastDate = x.date
      if (Math.abs(x.qty - it.qty) > 0.0001) diff.push({ item_name: it.name, sent: it.qty, received: x.qty, unit: it.unit })
    }
    const issue: TransferDoc['issue'] = got === 0 ? 'not_received' : missing.length ? 'partial' : diff.length ? 'qty_diff' : 'ok'
    const date = d.head.move_date
    rows.push({
      doc_id: id, date, status: d.head.doc_status || '', type: d.head.export_type || '',
      from: fromL, to: toL, lines: d.items.size, cost: d.cost,
      received_lines: got, received_date: lastDate, missing, qty_diff: diff,
      days_open: issue === 'ok' ? null : Math.round((Date.parse(today) - Date.parse(date)) / 86400_000),
      issue,
    })
  }
  rows.sort((a, b) => (a.issue === 'ok' ? 1 : 0) - (b.issue === 'ok' ? 1 : 0) || b.date.localeCompare(a.date))
  const count = (k: TransferDoc['issue']) => rows.filter(r => r.issue === k).length
  return {
    from, to,
    summary: { docs: rows.length, ok: count('ok'), not_received: count('not_received'), partial: count('partial'), qty_diff: count('qty_diff'),
      open_cost: rows.filter(r => r.issue !== 'ok').reduce((s, r) => s + r.cost, 0) },
    docs: rows,
  }
}
