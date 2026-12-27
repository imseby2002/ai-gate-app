// IVT（iPOS 進銷存）出入庫逐筆明細：FABI 連接器分批送進來，存到 ivt_stock_lines。
// 倉庫以 pos_store_map（source = 'ivt'，store_uid = warehouse_uid）對應到系統門市代號。
import { createAdminClient } from '@/lib/supabase/admin'
import { matchStore, vnDate } from '@/lib/pos-daily/fabi'

type Admin = ReturnType<typeof createAdminClient>
export type IvtDirection = 'out' | 'in'

/** 出庫類型（gi_type），對照 IVT 前端 GI-1~9 */
export const IVT_GI_TYPES: Record<number, { vi: string; zh: string }> = {
  1: { vi: 'Xuất bán hàng', zh: '銷售出貨' },
  2: { vi: 'Xuất điều chỉnh', zh: '調整出庫' },
  3: { vi: 'Xuất điều chuyển', zh: '調撥出庫' },
  4: { vi: 'Xuất hủy', zh: '報廢' },
  5: { vi: 'Xuất khác', zh: '其他出庫' },
  6: { vi: 'Xuất chế biến', zh: '加工耗用' },
  7: { vi: 'Xuất bán POS', zh: 'POS 銷售耗用' },
  8: { vi: 'Xuất trả lại', zh: '退貨出庫' },
  9: { vi: 'Xuất sơ chế', zh: '前處理出庫' },
}
/** 入庫類型（gr_type），對照 IVT 前端 GR-1~10 */
export const IVT_GR_TYPES: Record<number, { vi: string; zh: string }> = {
  1: { vi: 'Nhập mua hàng', zh: '進貨' },
  2: { vi: 'Nhập điều chỉnh', zh: '調整入庫' },
  3: { vi: 'Nhập điều chuyển', zh: '調撥入庫' },
  4: { vi: 'Nhập chế biến', zh: '加工入庫' },
  5: { vi: 'Nhập khác', zh: '其他入庫' },
  8: { vi: 'Nhập trả lại', zh: '退貨入庫' },
  9: { vi: 'Nhập sơ chế', zh: '前處理入庫' },
  10: { vi: 'Nhập thu hồi', zh: '回收入庫' },
}

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)

/** 這次要抓哪些日期：昨天與（越南 22 點後的）今天一律重抓，再補最近 lookback 天出／入庫任一方向未完整的日子 */
export async function planIvtDates(admin: Admin, ownerId: string, lookback = 7): Promise<string[]> {
  const today = vnDate()
  const hourVN = new Date(Date.now() + 7 * 3600_000).getUTCHours()
  const from = addDays(today, -lookback)
  const { data } = await admin.from('ivt_sync_days').select('sync_date, direction').eq('owner_id', ownerId).gte('sync_date', from)
  const have = new Map<string, number>()
  for (const r of data ?? []) have.set(String(r.sync_date), (have.get(String(r.sync_date)) ?? 0) + 1)
  const out = new Set<string>()
  if (hourVN >= 22) out.add(today)
  out.add(addDays(today, -1))
  for (let i = 2; i <= lookback; i++) { const d = addDays(today, -i); if ((have.get(d) ?? 0) < 2) out.add(d) }
  return Array.from(out).sort()
}

const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
const s = (v: unknown, max = 300) => { if (v === null || v === undefined) return null; const x = String(v).trim(); return x ? x.slice(0, max) : null }
const tsSec = (v: unknown) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? new Date(x * 1000).toISOString() : null }

type Raw = Record<string, unknown>

/** IVT 明細轉成 ivt_stock_lines 欄位；用到的欄位以外原樣放 extra */
export function normalizeLine(r: Raw, direction: IvtDirection, ownerId: string, date: string) {
  const p = direction === 'out' ? 'gi' : 'gr'
  const dateKey = direction === 'out' ? 'good_issue_date' : 'good_receipt_date'
  const used = new Set<string>()
  const g = (k: string) => { used.add(k); return r[k] }
  const ref = g('referer_info')
  const refId = Array.isArray(ref) && ref[0] && typeof ref[0] === 'object' ? s((ref[0] as Raw).financial_paper_id, 80) : null
  const row = {
    owner_id: ownerId, direction, move_date: date,
    line_id: s(g('id'), 64),
    doc_uid: s(g(`${p}_uid`), 64),
    doc_id: s(g(`${p}_id`), 80),
    doc_type: r[`${p}_type`] != null && Number.isFinite(Number(r[`${p}_type`])) ? Number(g(`${p}_type`)) : null,
    doc_status: s(g(`${p}_status`), 40),
    export_type: s(g('export_type'), 60),
    doc_time: tsSec(g(dateKey)) ?? tsSec(g(`${p}_date`)),
    from_warehouse_uid: s(g('from_warehouse_uid'), 64),
    from_warehouse_id: s(g('from_warehouse_id'), 64),
    from_warehouse_name: s(g('from_warehouse_name')),
    to_warehouse_uid: s(g('to_warehouse_uid'), 64),
    to_warehouse_id: s(g('to_warehouse_id'), 64),
    to_warehouse_name: s(g('to_warehouse_name')),
    customer_uid: s(g('customer_uid'), 64),
    supplier_uid: s(g('supplier_uid'), 64),
    item_uid: s(g('item_uid'), 64),
    item_id: s(g('item_id'), 80),
    item_name: s(g('item_name')),
    item_class_id: s(g('item_class_id'), 64),
    item_class_name: s(g('item_class_name')),
    unit_name: s(g('unit_name'), 40),
    main_unit_name: s(g('main_unit_name'), 40),
    quantity: n(g('quantity')),
    main_unit_qty: n(g('main_unit_qty')),
    price: n(g('price')),
    main_unit_price: n(g('main_unit_price')),
    amount: n(g('amount')),
    vat: n(g('vat')),
    amount_vat: n(g('amount_vat')),
    discount_amount: n(g('discount_amount')),
    sub_total: n(g('sub_total')),
    price_cost: n(g('price_cost')),
    amount_cost: n(g('amount_cost')),
    doc_note: s(g(`${p}_note`), 1000),
    item_note: s(g('item_note'), 1000),
    reason_name: s(g('reason_name')),
    ref_doc_id: refId,
    extra: null as Raw | null,
  }
  used.add(dateKey); used.add(`${p}_date`); used.add(`${p}_type`)
  const extra: Raw = {}
  for (const [k, v] of Object.entries(r)) {
    if (used.has(k) || v === null || v === undefined || v === '' || v === 0) continue
    extra[k] = v
  }
  if (Array.isArray(ref) && ref.length) extra.referer_info = ref
  row.extra = Object.keys(extra).length ? extra : null
  return row
}

/** 寫入某一天某方向的第 part 批（共 parts 批）；第 0 批先清掉這一天，最後一批記錄完成 */
export async function ingestIvtPart(admin: Admin, ownerId: string, b: { date: string; direction: IvtDirection; part: number; parts: number; expected?: number | null; rows: Raw[] }) {
  const { date, direction, part, parts } = b
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式錯誤')
  if (direction !== 'out' && direction !== 'in') throw new Error('方向錯誤')
  if (!Number.isInteger(part) || !Number.isInteger(parts) || part < 0 || parts < 1 || part >= parts) throw new Error('批次編號錯誤')

  if (part === 0) {
    await admin.from('ivt_sync_days').delete().eq('owner_id', ownerId).eq('sync_date', date).eq('direction', direction)
    for (;;) {
      // 分段刪除，避免一次刪太多逾時
      const { data } = await admin.from('ivt_stock_lines').select('id').eq('owner_id', ownerId).eq('move_date', date).eq('direction', direction).limit(5000)
      if (!data?.length) break
      const { error } = await admin.from('ivt_stock_lines').delete().in('id', data.map(x => x.id))
      if (error) throw new Error(error.message)
    }
  }

  const rows = (b.rows ?? []).filter(r => r && typeof r === 'object').map(r => normalizeLine(r, direction, ownerId, date))
  for (let i = 0; i < rows.length; i += 1000) {
    const { error } = await admin.from('ivt_stock_lines').insert(rows.slice(i, i + 1000))
    if (error) throw new Error(error.message)
  }

  await registerWarehouses(admin, ownerId, rows)

  let total: number | null = null
  if (part === parts - 1) {
    const { count } = await admin.from('ivt_stock_lines').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId).eq('move_date', date).eq('direction', direction)
    total = count ?? 0
    const { error } = await admin.from('ivt_sync_days').upsert({
      owner_id: ownerId, sync_date: date, direction, rows: total,
      expected: Number.isFinite(Number(b.expected)) ? Number(b.expected) : null, completed_at: new Date().toISOString(),
    }, { onConflict: 'owner_id,sync_date,direction' })
    if (error) throw new Error(error.message)
  }
  return { date, direction, part, parts, inserted: rows.length, total }
}

/** 新出現的倉庫記到 pos_store_map（source = 'ivt'），依名稱自動對應系統門市 */
async function registerWarehouses(admin: Admin, ownerId: string, rows: ReturnType<typeof normalizeLine>[]) {
  const seen = new Map<string, string>()
  for (const r of rows) {
    if (r.from_warehouse_uid) seen.set(r.from_warehouse_uid, r.from_warehouse_name ?? '')
    if (r.to_warehouse_uid) seen.set(r.to_warehouse_uid, r.to_warehouse_name ?? '')
  }
  if (!seen.size) return
  const { data: maps } = await admin.from('pos_store_map').select('store_uid').eq('owner_id', ownerId).eq('source', 'ivt').in('store_uid', Array.from(seen.keys()))
  const have = new Set((maps ?? []).map(m => m.store_uid as string))
  const fresh = Array.from(seen.entries()).filter(([uid]) => !have.has(uid))
  if (!fresh.length) return
  const { data: pnl } = await admin.from('pnl_stores').select('code, name, name_vi, aliases, kind').eq('owner_id', ownerId).eq('archived', false)
  const candidates = (pnl ?? []).filter(x => x.kind === 'store') as { code: string; name: string; name_vi: string | null; aliases: string[] | null }[]
  await admin.from('pos_store_map').upsert(
    fresh.map(([uid, name]) => ({ owner_id: ownerId, source: 'ivt', store_uid: uid, store_name: name, store_code: name ? matchStore(name, candidates) : null })),
    { onConflict: 'owner_id,source,store_uid' },
  )
}
