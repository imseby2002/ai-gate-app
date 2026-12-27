// IVT（iPOS 進銷存）出入庫明細：FABI 連接器分批送進來。
// - POS 銷售耗用（出庫 gi_type 7）彙總到 ivt_pos_usage_daily（每日 × 倉庫 × 品項），保留 IVT_LINES_KEEP_DAYS 天；
//   更早的併入 ivt_pos_usage_monthly（每月 × 倉庫 × 品項），永久保留
// - 其他出入庫逐筆存到 ivt_stock_lines，保留 IVT_LINES_KEEP_DAYS 天
// - 完整逐筆每天由連接器壓成 CSV（gzip）送來，存到系統 Google Drive（ivt_archive_files 記錄）
// 倉庫以 pos_store_map（source = 'ivt'，store_uid = warehouse_uid）對應到系統門市代號。
import { createAdminClient } from '@/lib/supabase/admin'
import { matchStore, vnDate } from '@/lib/pos-daily/fabi'
import { deleteDriveFile, findOrCreateFolder, getSystemDriveToken, uploadToDrive } from '@/lib/backup/drive-fs'

export const IVT_LINES_KEEP_DAYS = 60
export const IVT_POS_GI_TYPE = 7
const DRIVE_ROOT = 'AI-GATE 系統存檔'
const DRIVE_IVT = 'IVT 進銷存'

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

/** 這次要抓哪些日期：昨天與（越南 22 點後的）今天一律重抓，再補最近 lookback 天出／入庫或 Drive 存檔未完整的日子 */
export async function planIvtDates(admin: Admin, ownerId: string, lookback = 7): Promise<string[]> {
  const today = vnDate()
  const hourVN = new Date(Date.now() + 7 * 3600_000).getUTCHours()
  const from = addDays(today, -lookback)
  const [{ data }, { data: files }] = await Promise.all([
    admin.from('ivt_sync_days').select('sync_date, direction').eq('owner_id', ownerId).gte('sync_date', from),
    admin.from('ivt_archive_files').select('sync_date, direction, idx, total').eq('owner_id', ownerId).gte('sync_date', from),
  ])
  const archived = new Map<string, number>()
  for (const f of files ?? []) archived.set(`${f.sync_date}|${f.direction}`, (archived.get(`${f.sync_date}|${f.direction}`) ?? 0) + 1)
  const fileTotal = new Map((files ?? []).map(f => [`${f.sync_date}|${f.direction}`, Number(f.total)]))
  const have = new Map<string, number>()
  for (const r of data ?? []) {
    const k = `${r.sync_date}|${r.direction}`
    if ((archived.get(k) ?? 0) >= (fileTotal.get(k) ?? 1)) have.set(String(r.sync_date), (have.get(String(r.sync_date)) ?? 0) + 1)
  }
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
export async function ingestIvtPart(admin: Admin, ownerId: string, b: { date: string; direction: IvtDirection; part: number; parts: number; expected?: number | null; received?: number; rows: Raw[] }) {
  const { date, direction, part, parts } = b
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式錯誤')
  if (direction !== 'out' && direction !== 'in') throw new Error('方向錯誤')
  if (!Number.isInteger(part) || !Number.isInteger(parts) || part < 0 || parts < 1 || part >= parts) throw new Error('批次編號錯誤')

  // 超過保留天數的日期（補抓舊資料）：逐筆不進資料庫（只存 Drive）；POS 耗用若該日已併入每月彙總就不再累加
  const isOld = date < addDays(vnDate(), -IVT_LINES_KEEP_DAYS)
  let skipPos = false
  if (isOld && direction === 'out') {
    const { data: rolled } = await admin.from('ivt_pos_rolled_days').select('move_date').eq('owner_id', ownerId).eq('move_date', date).maybeSingle()
    skipPos = !!rolled
  }

  if (part === 0) {
    await admin.from('ivt_sync_days').delete().eq('owner_id', ownerId).eq('sync_date', date).eq('direction', direction)
    if (direction === 'out' && !skipPos) {
      const { error } = await admin.from('ivt_pos_usage_daily').delete().eq('owner_id', ownerId).eq('move_date', date)
      if (error) throw new Error(error.message)
    }
    for (;;) {
      // 分段刪除，避免一次刪太多逾時
      const { data } = await admin.from('ivt_stock_lines').select('id').eq('owner_id', ownerId).eq('move_date', date).eq('direction', direction).limit(5000)
      if (!data?.length) break
      const { error } = await admin.from('ivt_stock_lines').delete().in('id', data.map(x => x.id))
      if (error) throw new Error(error.message)
    }
  }

  const all = (b.rows ?? []).filter(r => r && typeof r === 'object').map(r => normalizeLine(r, direction, ownerId, date))
  const isPos = (r: ReturnType<typeof normalizeLine>) => direction === 'out' && r.doc_type === IVT_POS_GI_TYPE
  const lines = isOld ? [] : all.filter(r => !isPos(r))
  for (let i = 0; i < lines.length; i += 1000) {
    const { error } = await admin.from('ivt_stock_lines').insert(lines.slice(i, i + 1000))
    if (error) throw new Error(error.message)
  }

  // POS 銷售耗用：這一批先彙總，再累加到每日彙總表
  const agg = new Map<string, Record<string, unknown> & { line_count: number; quantity: number; main_unit_qty: number; amount: number; amount_cost: number }>()
  for (const r of all) {
    if (skipPos || !isPos(r)) continue
    const wh = r.from_warehouse_uid ?? ''
    const itemKey = r.item_uid ?? r.item_id ?? ''
    const k = `${wh}|${itemKey}`
    const a = agg.get(k) ?? {
      owner_id: ownerId, move_date: date, warehouse_uid: wh, warehouse_name: r.from_warehouse_name, item_key: itemKey,
      item_uid: r.item_uid, item_id: r.item_id, item_name: r.item_name, item_class_name: r.item_class_name,
      unit_name: r.unit_name, main_unit_name: r.main_unit_name, line_count: 0, quantity: 0, main_unit_qty: 0, amount: 0, amount_cost: 0,
    }
    a.line_count += 1
    a.quantity += r.quantity
    a.main_unit_qty += r.main_unit_qty
    a.amount += r.amount
    a.amount_cost += r.amount_cost
    agg.set(k, a)
  }
  const aggRows = Array.from(agg.values())
  for (let i = 0; i < aggRows.length; i += 2000) {
    const { error } = await admin.rpc('ivt_pos_usage_add', { p_rows: aggRows.slice(i, i + 2000) })
    if (error) throw new Error(error.message)
  }

  await registerWarehouses(admin, ownerId, all)

  // 每一批回報收到幾筆，最後一批的 total 由連接器累加（POS 耗用不逐筆存，無法用資料表筆數核對）
  const received = (b.received ?? 0) + all.length
  let total: number | null = null
  if (part === parts - 1) {
    total = received
    const { error } = await admin.from('ivt_sync_days').upsert({
      owner_id: ownerId, sync_date: date, direction, rows: total,
      expected: Number.isFinite(Number(b.expected)) ? Number(b.expected) : null, completed_at: new Date().toISOString(),
    }, { onConflict: 'owner_id,sync_date,direction' })
    if (error) throw new Error(error.message)
    await pruneOldLines(admin, ownerId)
  }
  return { date, direction, part, parts, inserted: all.length, lines: lines.length, posGroups: aggRows.length, skippedPos: skipPos, received, total }
}

/** 刪掉超過保留天數的逐筆明細（完整逐筆已存在 Google Drive），並把超過保留天數的 POS 每日彙總併入每月彙總 */
async function pruneOldLines(admin: Admin, ownerId: string) {
  const cutoff = addDays(vnDate(), -IVT_LINES_KEEP_DAYS)
  const { error: rollErr } = await admin.rpc('ivt_pos_usage_rollup', { p_owner: ownerId, p_cutoff: cutoff })
  if (rollErr) throw new Error(rollErr.message)
  for (let i = 0; i < 50; i++) {
    const { data } = await admin.from('ivt_stock_lines').select('id').eq('owner_id', ownerId).lt('move_date', cutoff).limit(5000)
    if (!data?.length) break
    const { error } = await admin.from('ivt_stock_lines').delete().in('id', data.map(x => x.id))
    if (error) throw new Error(error.message)
  }
}

/** 連接器送來的完整逐筆 CSV（gzip），存到系統 Google Drive：AI-GATE 系統存檔 / IVT 進銷存 / owner-{前 8 碼} / YYYY-MM /
 *  同一天同方向重抓時，第 0 個檔先刪掉舊檔 */
export async function archiveIvtFile(admin: Admin, ownerId: string, a: { date: string; direction: IvtDirection; idx: number; total: number; rows: number; data: Buffer }) {
  const { date, direction, idx, total } = a
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式錯誤')
  if (direction !== 'out' && direction !== 'in') throw new Error('方向錯誤')
  if (!Number.isInteger(idx) || !Number.isInteger(total) || idx < 0 || total < 1 || idx >= total) throw new Error('檔案編號錯誤')
  if (!a.data.length || a.data[0] !== 0x1f || a.data[1] !== 0x8b) throw new Error('檔案不是 gzip 格式')

  const token = await getSystemDriveToken()
  if (idx === 0) {
    const { data: old } = await admin.from('ivt_archive_files').select('drive_file_id').eq('owner_id', ownerId).eq('sync_date', date).eq('direction', direction)
    for (const f of old ?? []) await deleteDriveFile(token, f.drive_file_id as string).catch(() => {})
    await admin.from('ivt_archive_files').delete().eq('owner_id', ownerId).eq('sync_date', date).eq('direction', direction)
  }
  const company = `owner-${ownerId.slice(0, 8)}`
  const root = await findOrCreateFolder(token, DRIVE_ROOT)
  const ivt = await findOrCreateFolder(token, DRIVE_IVT, root)
  const comp = await findOrCreateFolder(token, company, ivt)
  const month = await findOrCreateFolder(token, date.slice(0, 7), comp)
  const name = `${date}_${direction === 'out' ? '出庫' : '入庫'}${total > 1 ? `_${idx + 1}of${total}` : ''}.csv.gz`
  const fileId = await uploadToDrive(token, month, name, a.data, 'application/gzip')
  const { error } = await admin.from('ivt_archive_files').upsert({
    owner_id: ownerId, sync_date: date, direction, idx, total, drive_file_id: fileId, name, rows: Math.max(0, Math.floor(a.rows || 0)), bytes: a.data.length,
    uploaded_at: new Date().toISOString(),
  }, { onConflict: 'owner_id,sync_date,direction,idx' })
  if (error) throw new Error(error.message)
  return { name, fileId, bytes: a.data.length }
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
