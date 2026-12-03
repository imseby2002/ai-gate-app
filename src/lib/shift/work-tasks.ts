// 工作回報：週期計算（每日／每週／每月）、指派對象判斷與共用型別
import { addDays, weekdayOf } from '@/lib/shift/time'

export const WORK_PHOTO_BUCKET = 'work-report-photos'
export const MAX_PHOTOS = 5
export const MAX_PHOTO_SIZE = 10 * 1024 * 1024
export const TASK_COLS = 'id, scope, store, employee_ids, shared, title, description, frequency, weekday, month_day, require_photo, min_photos, sort, active'

export type Frequency = 'daily' | 'weekly' | 'monthly'
export type Scope = 'all' | 'store' | 'employees'
export const FREQUENCIES: Frequency[] = ['daily', 'weekly', 'monthly']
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

/** 該日期所屬週期的起始日：每日＝當天；每週＝週一；每月＝當月 1 日 */
export function periodStart(freq: Frequency, date: string): string {
  if (freq === 'weekly') return addDays(date, -((weekdayOf(date) + 6) % 7))
  if (freq === 'monthly') return date.slice(0, 8) + '01'
  return date
}

/** 週期期限日 */
export function periodDue(task: Pick<WorkTask, 'frequency' | 'weekday' | 'month_day'>, date: string): string {
  const start = periodStart(task.frequency, date)
  if (task.frequency === 'weekly') return addDays(start, ((task.weekday ?? 0) + 6) % 7)
  if (task.frequency === 'monthly') {
    const d = Math.min(task.month_day ?? daysInMonth(start), daysInMonth(start))
    return start.slice(0, 8) + String(d).padStart(2, '0')
  }
  return start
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
    weekday: frequency === 'weekly' ? (Number.isInteger(wd) && wd >= 0 && wd <= 6 ? wd : 1) : null,
    month_day: frequency === 'monthly' ? (Number.isInteger(md) && md >= 1 && md <= 31 ? md : 31) : null,
    require_photo,
    min_photos: require_photo ? Math.max(1, min) : 0,
    sort: Number.isFinite(Number(b.sort)) ? Math.floor(Number(b.sort)) : 0,
    active: b.active !== false,
  }
}
