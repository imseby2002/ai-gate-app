// FEELING TEA 損益表公式（照每月損益 Excel 的原公式自動計算）
// 只在科目表含「svc_fee（CHI PHI SU DUNG）」的公司啟用；某格已有人工／匯入值時以該值為準，公式只補沒有值的格子。

type Vals = Record<string, number>
interface Line { code: string; section: string; kind: string }
interface Store { id: string; code: string; kind: string }

const NON_COST = new Set(['revenue', 'bonus', 'compare', 'analysis'])

export function formulasEnabled(lines: Line[]) {
  return lines.some(l => l.code === 'svc_fee')
}

/**
 * 依 Excel 公式補自動值（直接寫進 auto）。
 * - 辦公室分攤 = 辦公室實際費用 ÷ 有營業額的單位數
 * - CHI PHI SU DUNG = 營業額 × 5%
 * - VAT = (營業額 − 原料使用) × 10%
 * - THUE THU NHAP = MAX((營業額 − 總費用) × 25%, 0)
 * - 績效獎金1 = 毛利 × 2%；績效獎金2 = MAX((毛利 − 房租 − 房租稅 − 分攤 − 0.5×CHI PHI SU DUNG − 廣告 − 維修 − 稅金) × 1%, 0)
 * - 成就獎1／2 = MAX((營業額 − 上月／去年同月營業額) × 0.1%, 0)
 * - 營收獎金 = 營業額 × 1.2%（倉庫 4%）
 * 毛利 = 營業額 − 銷貨成本與營運費用（Excel「tong fee under control」）
 */
export function applyFormulas(opts: {
  stores: Store[]
  lines: Line[]
  auto: Record<string, Vals>          // 會被寫入
  entries: Record<string, Vals>       // 人工／匯入值（優先）
  prevRevenue: Record<string, number> // 上月營業額
  lastYearRevenue: Record<string, number>
}) {
  const { stores, lines, auto, entries, prevRevenue, lastYearRevenue } = opts
  if (!formulasEnabled(lines)) return
  const has = new Set(lines.map(l => l.code))
  const detail = lines.filter(l => l.kind === 'detail')
  const val = (sid: string, code: string) => entries[sid]?.[code] ?? auto[sid]?.[code] ?? 0
  const set = (sid: string, code: string, v: number) => {
    if (!has.has(code) || entries[sid]?.[code] !== undefined) return
    ;(auto[sid] ??= {})[code] = Math.round(v)
  }
  const sumSections = (sid: string, secs: string[]) => detail.filter(l => secs.includes(l.section)).reduce((s, l) => s + val(sid, l.code), 0)

  const isUnit = (s: Store) => s.kind === 'store' || s.kind === 'warehouse'
  const units = stores.filter(isUnit)
  const offices = stores.filter(s => s.kind === 'office') // 總部／未歸屬不是辦公室費用

  // 辦公室分攤：辦公室實際費用（不含分攤沖回）平均分到有營業額的單位
  const officeActual = offices.reduce((s, o) =>
    s + detail.filter(l => !NON_COST.has(l.section) && l.code !== 'alloc_office').reduce((a, l) => a + val(o.id, l.code), 0), 0)
  const active = units.filter(u => val(u.id, 'revenue') > 0)
  if (officeActual > 0 && active.length > 0) {
    for (const u of active) set(u.id, 'alloc_office', officeActual / active.length)
  }

  for (const u of units) {
    const rev = val(u.id, 'revenue')
    if (!rev) continue
    const feeCtrl = sumSections(u.id, ['cogs', 'opex'])
    const gp = rev - feeCtrl
    set(u.id, 'svc_fee', rev * 0.05)
    const svc = val(u.id, 'svc_fee')
    const rentPart = val(u.id, 'rent') + val(u.id, 'rent_tax')
    const alloc = val(u.id, 'alloc_office') + val(u.id, 'alloc_warehouse')
    const ads = val(u.id, 'advertising'), repair = val(u.id, 'repair'), pos = val(u.id, 'pos_fee')
    const taxes = sumSections(u.id, ['tax'])
    const total = feeCtrl + rentPart + alloc + svc + ads + repair + pos + taxes
    set(u.id, 'vat_est', (rev - val(u.id, 'material_used')) * 0.1)
    set(u.id, 'income_tax_est', Math.max((rev - total) * 0.25, 0))
    set(u.id, 'bonus_kqkd1', gp * 0.02)
    set(u.id, 'bonus_kqkd2', Math.max((gp - rentPart - alloc - svc * 0.5 - ads - repair - taxes) * 0.01, 0))
    if (prevRevenue[u.id]) set(u.id, 'bonus_achv1', Math.max((rev - prevRevenue[u.id]) * 0.001, 0))
    if (lastYearRevenue[u.id]) set(u.id, 'bonus_achv2', Math.max((rev - lastYearRevenue[u.id]) * 0.001, 0))
    set(u.id, 'bonus_revenue', rev * (u.kind === 'warehouse' ? 0.04 : 0.012)) // 倉庫 4%、門市 1.2%
  }
}
