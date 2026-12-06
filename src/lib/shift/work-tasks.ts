// 工作回報：週期計算（每日／每 N 週／每 N 月／不定時；每期需完成 times 次）、指派對象判斷與共用型別
import { addDays, weekdayOf } from '@/lib/shift/time'

export const WORK_PHOTO_BUCKET = 'work-report-photos'
export const MAX_PHOTOS = 5
export const MAX_PHOTO_SIZE = 10 * 1024 * 1024
export const TASK_COLS = 'id, scope, store, employee_ids, shared, title, description, frequency, every, times, weekday, month_day, require_photo, min_photos, sort, active'

export type Frequency = 'daily' | 'weekly' | 'monthly' | 'adhoc'
export type Scope = 'all' | 'store' | 'employees'
export const FREQUENCIES: Frequency[] = ['daily', 'weekly', 'monthly', 'adhoc']
/** 不定時工作沒有期限：用遠未來日期，不會進入提醒／逾期／完成率 */
export const NO_DUE = '9999-12-31'
const SCOPES: Scope[] = ['all', 'store', 'employees']

export interface WorkTask {
  id: string
  scope: Scope
  store: string | null
  employee_ids: string[]
  shared: boolean
  title: string
  description: string
  frequency: Frequency
  every: number        // 每 N 週／每 N 月（1＝每週／每月）
  times: number        // 每個週期需完成次數
  weekday: number | null
  month_day: number | null
  require_photo: boolean
  min_photos: number
  sort: number
  active: boolean
}

export interface TaskEmployee { id: string; name: string; store: string }

const daysInMonth = (date: string) => {
  const [y, m] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

type Period = Pick<WorkTask, 'frequency'> & { every?: number | null }
const EPOCH_MONDAY = '1970-01-05'
const dayNo = (d: string) => Math.round(Date.parse(d + 'T00:00:00Z') / 86400000)
const ym = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`

/**
 * 該日期所屬週期的起始日：每日／不定時＝當天；每 N 週＝週一（自 1970-01-05 起每 N 週一期）；
 * 每 N 月＝當期第一個月 1 日（自 1 月起每 N 個月一期，例：每 2 月＝1、3、5…月；每 3 月＝1、4、7、10 月）
 */
export function periodStart(task: Period | Frequency, date: string): string {
  const t: Period = typeof task === 'string' ? { frequency: task } : task
  const n = Math.max(1, t.every ?? 1)
  if (t.frequency === 'weekly') {
    const monday = addDays(date, -((weekdayOf(date) + 6) % 7))
    const w = Math.floor((dayNo(monday) - dayNo(EPOCH_MONDAY)) / 7)
    return addDays(monday, -((w % n) * 7))
  }
  if (t.frequency === 'monthly') {
    const [y, m] = date.split('-').map(Number)
    const i = y * 12 + (m - 1)
    return ym(i - (i % n))
  }
  return date
}

/** 週期期限日：每 N 週＝最後一週的指定星期；每 N 月＝最後一個月的指定日；不定時＝無期限 */
export function periodDue(task: Period & Pick<WorkTask, 'weekday' | 'month_day'>, date: string): string {
  if (task.frequency === 'adhoc') return NO_DUE
  const n = Math.max(1, task.every ?? 1)
  const start = periodStart(task, date)
  if (task.frequency === 'weekly') return addDays(start, (n - 1) * 7 + ((task.weekday ?? 0) + 6) % 7)
  if (task.frequency === 'monthly') {
    const [y, m] = start.split('-').map(Number)
    const last = ym(y * 12 + (m - 1) + n - 1)
    const d = Math.min(task.month_day ?? daysInMonth(last), daysInMonth(last))
    return last.slice(0, 8) + String(d).padStart(2, '0')
  }
  return start
}

/** 本期有效（未退回）提交數是否已達 times */
export function periodDone(task: Pick<WorkTask, 'shared' | 'times'>, subs: { employee_id: string; status: string }[], employeeId: string): boolean {
  const valid = subs.filter(s => s.status !== 'rejected' && (task.shared || s.employee_id === employeeId))
  return valid.length >= Math.max(1, task.times ?? 1)
}

/** 頻率文字（中／越）：每 2 週 3 次 → 「3 lần / 2 tuần · 每 2 週 3 次」 */
export function freqLabel(t: Pick<WorkTask, 'frequency' | 'every' | 'times'>): { zh: string; vi: string } {
  const n = Math.max(1, t.every ?? 1), k = Math.max(1, t.times ?? 1)
  if (t.frequency === 'adhoc') return { zh: '不定時', vi: 'Không định kỳ' }
  if (t.frequency === 'daily') return { zh: k > 1 ? `每日 ${k} 次` : '每日', vi: k > 1 ? `${k} lần/ngày` : 'Hằng ngày' }
  const zu = t.frequency === 'weekly' ? '週' : (n === 12 ? '年' : '月'), vu = t.frequency === 'weekly' ? 'tuần' : (n === 12 ? 'năm' : 'tháng')
  const nn = n === 12 && t.frequency === 'monthly' ? 1 : n
  return {
    zh: `${nn > 1 ? `每 ${nn} ${zu === '月' ? '個月' : zu}` : `每${zu}`}${k > 1 ? ` ${k} 次` : ''}`,
    vi: `${k} lần/${nn > 1 ? `${nn} ` : ''}${vu}`,
  }
}

const UNIT: Record<string, { f: Frequency; mult: number }> = {
  天: { f: 'daily', mult: 1 }, 日: { f: 'daily', mult: 1 }, 周: { f: 'weekly', mult: 1 }, 週: { f: 'weekly', mult: 1 },
  月: { f: 'monthly', mult: 1 }, 年: { f: 'monthly', mult: 12 },
}
/**
 * 匯入一行文字：「擦拭鋁框與玻璃( 3次/周)」「洗保潔墊(1次/2月或髒汙)」「大門內外 擦拭 1次/月」「拖鞋清洗 不定時」
 * 次數範圍取下限（2~3次/周 → 2 次）；頻率後的補充文字放進說明；看不懂頻率的當作不定時
 */
export function parseTaskLine(line: string): { title: string; description: string; frequency: Frequency; every: number; times: number } | null {
  const raw = line.replace(/\\\s*$/, '').trim()
  if (!raw) return null
  const re = /[（(]?\s*(\d+)\s*(?:[~～-]\s*(\d+)\s*)?次\s*\/\s*(\d*)\s*個?\s*(天|日|周|週|月|年)([^)）]*)[)）]?/
  const m = re.exec(raw)
  if (!m) {
    const adhoc = /不定時|不定期|隨時/.test(raw)
    const title = raw.replace(/不定時|不定期|隨時/g, '').replace(/[,，、\s]+$/, '').trim()
    return { title: title || raw, description: adhoc ? '' : '（未辨識頻率）', frequency: 'adhoc', every: 1, times: 1 }
  }
  const unit = UNIT[m[4]]
  const every = Math.min(12, Math.max(1, (Number(m[3]) || 1) * unit.mult))
  const range = m[2] ? `建議 ${m[1]}~${m[2]} 次` : ''
  const title = (raw.slice(0, m.index) + raw.slice(m.index + m[0].length)).replace(/[\s,，、]+$/, '').replace(/^[\s,，、]+/, '').trim()
  return { title: title || raw, description: [range, m[5].trim()].filter(Boolean).join('；'), frequency: unit.f, every: unit.f === 'daily' ? 1 : every, times: Math.max(1, Number(m[1]) || 1) }
}

/** 員工所屬門市：store 空白時以第一個管理門市為準 */
export const empStore = (e: { store?: string | null; managed_stores?: unknown }) =>
  String(e.store ?? '').trim() || (Array.isArray(e.managed_stores) && e.managed_stores.length ? String(e.managed_stores[0]) : '')

/** 此工作是否指派給該員工 */
export function assignedTo(task: Pick<WorkTask, 'scope' | 'store' | 'employee_ids'>, emp: TaskEmployee): boolean {
  if (task.scope === 'store') return !!task.store && task.store === emp.store
  if (task.scope === 'employees') return (task.employee_ids ?? []).includes(emp.id)
  return true
}

export function cleanTask(b: Record<string, unknown>) {
  const frequency: Frequency = FREQUENCIES.includes(b.frequency as Frequency) ? b.frequency as Frequency : 'daily'
  const scope: Scope = SCOPES.includes(b.scope as Scope) ? b.scope as Scope : 'all'
  const wd = Number(b.weekday)
  const md = Number(b.month_day)
  const min = Math.max(0, Math.min(MAX_PHOTOS, Math.floor(Number(b.min_photos ?? 1)) || 0))
  const require_photo = b.require_photo !== false
  const ids = Array.isArray(b.employee_ids) ? [...new Set(b.employee_ids.map(String).filter(s => /^[0-9a-f-]{36}$/i.test(s)))] : []
  return {
    scope,
    store: scope === 'store' ? String(b.store ?? '').trim() || null : null,
    employee_ids: scope === 'employees' ? ids : [],
    shared: b.shared === true,
    title: String(b.title ?? '').trim().slice(0, 200),
    description: String(b.description ?? '').trim().slice(0, 2000),
    frequency,
    every: frequency === 'weekly' || frequency === 'monthly' ? Math.min(12, Math.max(1, Math.floor(Number(b.every)) || 1)) : 1,
    times: frequency === 'adhoc' ? 1 : Math.min(31, Math.max(1, Math.floor(Number(b.times)) || 1)),
    weekday: frequency === 'weekly' ? (Number.isInteger(wd) && wd >= 0 && wd <= 6 ? wd : 1) : null,
    month_day: frequency === 'monthly' ? (Number.isInteger(md) && md >= 1 && md <= 31 ? md : 31) : null,
    require_photo,
    min_photos: require_photo ? Math.max(1, min) : 0,
    sort: Number.isFinite(Number(b.sort)) ? Math.floor(Number(b.sort)) : 0,
    active: b.active !== false,
  }
}
