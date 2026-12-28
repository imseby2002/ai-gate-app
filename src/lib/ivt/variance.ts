import type { createClient } from '@/lib/supabase/server'

type SB = Awaited<ReturnType<typeof createClient>>

// 由 IVT 連接器資料組出某門市某月的原料「規定 vs 實耗」：
//   規定用量 expected ＝ Xuất bán POS（ivt_pos_usage_daily／monthly，IVT 依點單×IVT 配方推算）
//   盤點調整 adjust   ＝ 盤虧（kiểm kê 調整出庫，doc_type 2 out）− 盤盈（doc_type 2 in）
//   報廢 waste        ＝ 出庫 doc_type 4（hư hỏng／rơi vỡ／hết hạn）
//   實耗 actual       ＝ expected ＋ adjust ＋ waste
//   進貨 in_total     ＝ 調入／採購入庫（doc_type 1、3 in）
// 數量一律用主單位（main_unit_qty）。倉庫以 pos_store_map（source='ivt'）對應門市代號。
export type IvtMovement = {
  material_code: string; material_name: string; unit: string
  expected: number; actual: number; adjust: number; waste: number; in_total: number
}

const PAGE = 1000

async function pageAll<T>(fetch: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await fetch(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    out.push(...(data ?? []))
    if (!data || data.length < PAGE) break
  }
  return out
}

export async function loadIvtMovements(supabase: SB, ownerId: string, store: string, year: number, month: number) {
  const { data: maps } = await supabase.from('pos_store_map').select('store_uid').eq('owner_id', ownerId).eq('source', 'ivt').eq('store_code', store)
  const uids = (maps ?? []).map(m => m.store_uid as string).filter(Boolean)
  if (uids.length === 0) return null

  const mm = String(month).padStart(2, '0')
  const from = `${year}-${mm}-01`
  const to = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`

  type U = { move_date?: string; item_id: string; item_name: string; main_unit_name: string; main_unit_qty: number }
  type L = { move_date: string; direction: string; doc_type: number; item_id: string; item_name: string; main_unit_name: string; main_unit_qty: number }
  const [daily, monthly, outs, ins] = await Promise.all([
    pageAll<U>((a, b) => supabase.from('ivt_pos_usage_daily').select('move_date, item_id, item_name, main_unit_name, main_unit_qty')
      .eq('owner_id', ownerId).in('warehouse_uid', uids).gte('move_date', from).lt('move_date', to).order('move_date').range(a, b)),
    pageAll<U>((a, b) => supabase.from('ivt_pos_usage_monthly').select('item_id, item_name, main_unit_name, main_unit_qty')
      .eq('owner_id', ownerId).in('warehouse_uid', uids).eq('month', from).range(a, b)),
    pageAll<L>((a, b) => supabase.from('ivt_stock_lines').select('move_date, direction, doc_type, item_id, item_name, main_unit_name, main_unit_qty')
      .eq('owner_id', ownerId).eq('direction', 'out').in('doc_type', [2, 4]).in('from_warehouse_uid', uids).gte('move_date', from).lt('move_date', to).order('id').range(a, b)),
    pageAll<L>((a, b) => supabase.from('ivt_stock_lines').select('move_date, direction, doc_type, item_id, item_name, main_unit_name, main_unit_qty')
      .eq('owner_id', ownerId).eq('direction', 'in').in('doc_type', [1, 2, 3]).in('to_warehouse_uid', uids).gte('move_date', from).lt('move_date', to).order('id').range(a, b)),
  ])
  if (daily.length + monthly.length + outs.length + ins.length === 0) return null

  const map = new Map<string, IvtMovement>()
  const get = (code: string, name: string, unit: string) => {
    let m = map.get(code)
    if (!m) { m = { material_code: code, material_name: name, unit, expected: 0, actual: 0, adjust: 0, waste: 0, in_total: 0 }; map.set(code, m) }
    if (!m.material_name && name) m.material_name = name
    if (!m.unit && unit) m.unit = unit
    return m
  }
  const days = new Set<string>()
  for (const u of [...daily, ...monthly]) {
    if (u.move_date) days.add(u.move_date)
    get(u.item_id, u.item_name, u.main_unit_name).expected += Number(u.main_unit_qty) || 0
  }
  for (const l of outs) {
    const m = get(l.item_id, l.item_name, l.main_unit_name)
    const q = Number(l.main_unit_qty) || 0
    if (l.doc_type === 2) m.adjust += q
    else m.waste += q
  }
  for (const l of ins) {
    const m = get(l.item_id, l.item_name, l.main_unit_name)
    const q = Number(l.main_unit_qty) || 0
    if (l.doc_type === 2) m.adjust -= q
    else m.in_total += q
  }
  for (const m of map.values()) m.actual = m.expected + m.adjust + m.waste

  const sorted = [...days].sort()
  return {
    rows: [...map.values()],
    // 每日明細涵蓋的日期（已滾入月表的部分不計）
    first_day: sorted[0] ?? null,
    last_day: sorted[sorted.length - 1] ?? null,
    day_count: sorted.length,
    rolled_monthly: monthly.length > 0,
  }
}
