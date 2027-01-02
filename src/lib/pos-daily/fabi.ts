// FABI（iPOS）每日營收：瀏覽器擴充套件連接器送進來的資料，存到 pos_daily_stores / pos_daily_items，
// 門市以 pos_store_map 對應到系統門市代號（pnl_stores.code），並把當月品項銷量彙總到 inv_pos_sales。
import { createHash, randomBytes } from 'crypto'
import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>

export const sha256 = (v: string) => createHash('sha256').update(v).digest('hex')
export const generatePosKey = () => `posk_${randomBytes(32).toString('base64url')}`

/** 驗證連接器金鑰（Authorization: Bearer posk_...），回傳所屬公司 owner */
export async function requirePosKey(req: NextRequest): Promise<{ admin: Admin; ownerId: string; keyId: string; version: string | null } | null> {
  const auth = req.headers.get('authorization') ?? ''
  const key = auth.replace(/^Bearer\s+/i, '').trim()
  if (!key.startsWith('posk_')) return null
  const admin = createAdminClient()
  const { data } = await admin.from('pos_connector_keys').select('id, owner_id, revoked_at').eq('key_hash', sha256(key)).maybeSingle()
  if (!data || data.revoked_at) return null
  const version = (req.headers.get('x-connector-version') ?? '').replace(/[^0-9.]/g, '').slice(0, 20) || null
  return { admin, ownerId: data.owner_id, keyId: data.id, version }
}

/** 越南時間的日期字串 YYYY-MM-DD */
export function vnDate(d = new Date()): string {
  return new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10)
}
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)

/** 這次要抓哪些日期：昨天與（越南 22 點後的）今天一律重抓，再補最近 14 天缺的日子 */
export async function planDates(admin: Admin, ownerId: string, lookback = 14): Promise<string[]> {
  const today = vnDate()
  const hourVN = new Date(Date.now() + 7 * 3600_000).getUTCHours()
  const from = addDays(today, -lookback)
  const { data } = await admin.from('pos_daily_stores').select('sales_date').eq('owner_id', ownerId).eq('source', 'fabi').gte('sales_date', from)
  const have = new Set((data ?? []).map(r => String(r.sales_date)))
  const out = new Set<string>()
  if (hourVN >= 22) out.add(today)
  out.add(addDays(today, -1))
  for (let i = 2; i <= lookback; i++) { const d = addDays(today, -i); if (!have.has(d)) out.add(d) }
  return Array.from(out).sort()
}

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase()
function core(name: string): string {
  return fold(name).replace(/feeling\s*tea/g, '').replace(/\(fb\)/g, '').replace(/\([^)]*\)/g, ' ').replace(/[0-9]+[a-z]?\b/g, ' ').replace(/[^a-z]+/g, ' ').trim()
}

/** 依店名自動對應系統門市代號；對不到回傳 null（由使用者在頁面上指定） */
export function matchStore(fabiName: string, stores: { code: string; name: string; name_vi: string | null; aliases: string[] | null }[]): string | null {
  const c = core(fabiName)
  if (!c) return null
  const hits = stores.filter(s => {
    const cands = [s.name, s.name_vi ?? '', ...(s.aliases ?? [])].map(core).filter(x => x.length >= 4)
    return cands.some(x => c === x || c.includes(x) || x.includes(c))
  })
  return hits.length === 1 ? hits[0].code : null
}

const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
const t = (v: unknown, max = 200) => String(v ?? '').trim().slice(0, max)

export interface FabiStoreRow { store_uid: string; store_name: string; [k: string]: unknown }
export interface FabiItemRow { item_id: string; item_name: string; [k: string]: unknown }

/** 寫入某一天的資料（覆蓋同一天），回傳摘要 */
export interface FabiPaymentRow { payment_method_id: string; payment_method_name?: string; [k: string]: unknown }
/** payments：{ brand: 全品牌合計, stores: { [store_uid]: 各門市 } }；沒送（null）就不動既有付款方式資料 */
export interface FabiPayments { brand: FabiPaymentRow[]; stores?: Record<string, FabiPaymentRow[]> | null }

export async function ingestDay(admin: Admin, ownerId: string, date: string, stores: FabiStoreRow[], items: Record<string, FabiItemRow[]>, payments?: FabiPayments | null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式錯誤')
  const validStores = stores.filter(s => s && t(s.store_uid, 64))

  // 門市對應：既有對應優先，沒有的依店名自動對應並記下
  const [{ data: maps }, { data: pnl }] = await Promise.all([
    admin.from('pos_store_map').select('store_uid, store_code').eq('owner_id', ownerId).eq('source', 'fabi'),
    admin.from('pnl_stores').select('code, name, name_vi, aliases, kind').eq('owner_id', ownerId).eq('archived', false),
  ])
  const codeOf = new Map((maps ?? []).map(m => [m.store_uid as string, (m.store_code as string | null) ?? null]))
  const candidates = (pnl ?? []).filter(s => s.kind === 'store') as { code: string; name: string; name_vi: string | null; aliases: string[] | null }[]
  const newMaps: Record<string, unknown>[] = []
  for (const s of validStores) {
    const uid = t(s.store_uid, 64)
    if (!codeOf.has(uid)) {
      const code = matchStore(t(s.store_name), candidates)
      codeOf.set(uid, code)
      newMaps.push({ owner_id: ownerId, source: 'fabi', store_uid: uid, store_name: t(s.store_name), store_code: code })
    }
  }
  if (newMaps.length) await admin.from('pos_store_map').upsert(newMaps, { onConflict: 'owner_id,source,store_uid' })

  const storeRows = validStores.map(s => {
    const uid = t(s.store_uid, 64)
    return {
      owner_id: ownerId, source: 'fabi', sales_date: date, store_uid: uid, store_name: t(s.store_name), store_code: codeOf.get(uid) ?? null,
      tran_count: n(s.total_sales), revenue_gross: n(s.revenue_gross), revenue_net: n(s.revenue_net),
      discount_amount: n(s.discount_amount), discount_extra_amount: n(s.discount_extra_amount), discount_detail_amount: n(s.amount_discount_detail),
      partner_marketing_amount: n(s.partner_marketing_amount), voucher_amount: n(s.voucher_amount), vat_amount: n(s.vat_amount),
      ship_fee_amount: n(s.ship_fee_amount), commission_amount: n(s.commission_amount), imported_at: new Date().toISOString(),
    }
  })

  const itemRows: Record<string, unknown>[] = []
  for (const [uid, list] of Object.entries(items ?? {})) {
    if (!Array.isArray(list)) continue
    for (const it of list) {
      const id = t(it?.item_id, 64)
      if (!id) continue
      itemRows.push({
        owner_id: ownerId, source: 'fabi', sales_date: date, store_uid: t(uid, 64), store_code: codeOf.get(t(uid, 64)) ?? null,
        item_id: id, item_name: t(it.item_name), unit_name: t(it.unit_name, 40) || null, item_type: t(it.item_type_name, 80) || null,
        item_class: t(it.item_class_name, 80) || null, quantity: n(it.quantity_sold), revenue_gross: n(it.revenue_gross), revenue_net: n(it.revenue_net),
        discount_amount: n(it.discount_amount), partner_marketing_amount: n(it.partner_marketing_amount),
        commission_amount: n(it.commission_amount), deduct_tax_amount: n(it.deduct_tax_amount),
      })
    }
  }

  const payRows: Record<string, unknown>[] = []
  if (payments && Array.isArray(payments.brand)) {
    const push = (uid: string, list: FabiPaymentRow[]) => {
      for (const p of list) {
        const id = t(p?.payment_method_id, 80)
        if (!id) continue
        payRows.push({
          owner_id: ownerId, source: 'fabi', sales_date: date, store_uid: uid, store_code: uid ? codeOf.get(uid) ?? null : null,
          payment_method_id: id, payment_method_name: t(p.payment_method_name, 120) || id,
          total_bill: Math.round(n(p.total_bill)), total_count: Math.round(n(p.total_count)), total_amount: n(p.total_amount),
          payment_fee_amount: n(p.total_payment_fee_amount ?? p.payment_fee_amount), imported_at: new Date().toISOString(),
        })
      }
    }
    push('', payments.brand)
    for (const [uid, list] of Object.entries(payments.stores ?? {})) if (Array.isArray(list)) push(t(uid, 64), list)
  }

  // 覆蓋這一天
  if (payments && Array.isArray(payments.brand)) {
    await admin.from('pos_daily_payments').delete().eq('owner_id', ownerId).eq('source', 'fabi').eq('sales_date', date)
    for (let i = 0; i < payRows.length; i += 1000) {
      const { error } = await admin.from('pos_daily_payments').insert(payRows.slice(i, i + 1000))
      if (error) throw new Error(`付款方式寫入失敗：${error.message}`)
    }
  }
  await admin.from('pos_daily_stores').delete().eq('owner_id', ownerId).eq('source', 'fabi').eq('sales_date', date)
  await admin.from('pos_daily_items').delete().eq('owner_id', ownerId).eq('source', 'fabi').eq('sales_date', date)
  if (storeRows.length) {
    const { error } = await admin.from('pos_daily_stores').insert(storeRows)
    if (error) throw new Error(error.message)
  }
  for (let i = 0; i < itemRows.length; i += 1000) {
    const { error } = await admin.from('pos_daily_items').insert(itemRows.slice(i, i + 1000))
    if (error) throw new Error(error.message)
  }

  const codes = Array.from(new Set(storeRows.map(r => r.store_code).filter((c): c is string => !!c)))
  await rollupMonth(admin, ownerId, date.slice(0, 7), codes)

  return {
    date,
    stores: storeRows.length,
    items: itemRows.length,
    payments: payRows.length,
    unmapped: storeRows.filter(r => !r.store_code).map(r => r.store_name),
    net: storeRows.reduce((a, r) => a + r.revenue_net, 0),
  }
}

/** 把某月 FABI 品項銷量彙總到 inv_pos_sales（庫存差異分析用），只覆蓋有 FABI 資料的門市 */
export async function rollupMonth(admin: Admin, ownerId: string, ym: string, codes: string[]) {
  if (!codes.length) return
  const [y, m] = ym.split('-').map(Number)
  const from = `${ym}-01`
  const to = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
  for (const code of codes) {
    const rows: { item_id: string; item_name: string; quantity: number; revenue_net: number }[] = []
    for (let off = 0; ; off += 1000) {
      const { data } = await admin.from('pos_daily_items').select('item_id, item_name, quantity, revenue_net')
        .eq('owner_id', ownerId).eq('source', 'fabi').eq('store_code', code).gte('sales_date', from).lt('sales_date', to)
        .range(off, off + 999)
      rows.push(...((data ?? []) as typeof rows))
      if (!data || data.length < 1000) break
    }
    const agg = new Map<string, { name: string; qty: number; rev: number }>()
    for (const r of rows) {
      const a = agg.get(r.item_id) ?? { name: r.item_name, qty: 0, rev: 0 }
      a.qty += Number(r.quantity) || 0
      a.rev += Number(r.revenue_net) || 0
      agg.set(r.item_id, a)
    }
    await admin.from('inv_pos_sales').delete().eq('owner_id', ownerId).eq('store', code).eq('year', y).eq('month', m)
    const recs = Array.from(agg.entries()).filter(([, a]) => a.qty || a.rev)
      .map(([id, a]) => ({ owner_id: ownerId, store: code, year: y, month: m, product_code: id, product_name: a.name, qty: a.qty, revenue: a.rev }))
    for (let i = 0; i < recs.length; i += 1000) await admin.from('inv_pos_sales').insert(recs.slice(i, i + 1000))
  }
}
