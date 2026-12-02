// 工作回報：週期計算（每日／每週／每月）與共用型別
import { addDays, weekdayOf } from '@/lib/shift/time'

export const WORK_PHOTO_BUCKET = 'work-report-photos'
export const MAX_PHOTOS = 5
export const MAX_PHOTO_SIZE = 10 * 1024 * 1024

export type Frequency = 'daily' | 'weekly' | 'monthly'
export const FREQUENCIES: Frequency[] = ['daily', 'weekly', 'monthly']

export interface WorkTask {
  id: string
  store: string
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

export interface WorkSubmission {
  id: string
  task_id: string
  period_start: string
  employee_id: string | null
  employee_name: string
  note: string
  photos: string[]
  status: 'submitted' | 'approved' | 'rejected'
  review_note: string
  created_at: string
}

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

export const WEEKDAY_LABEL = ['CN / 日', 'T2 / 一', 'T3 / 二', 'T4 / 三', 'T5 / 四', 'T6 / 五', 'T7 / 六']

export function cleanTask(b: Record<string, unknown>) {
  const frequency: Frequency = FREQUENCIES.includes(b.frequency as Frequency) ? b.frequency as Frequency : 'daily'
  const wd = Number(b.weekday)
  const md = Number(b.month_day)
  const min = Math.max(0, Math.min(MAX_PHOTOS, Math.floor(Number(b.min_photos ?? 1)) || 0))
  const require_photo = b.require_photo !== false
  return {
    title: String(b.title ?? '').trim().slice(0, 200),
    description: String(b.description ?? '').trim().slice(0, 2000),
    frequency,
    weekday: frequency === 'weekly' && Number.isInteger(wd) && wd >= 0 && wd <= 6 ? wd : frequency === 'weekly' ? 0 : null,
    month_day: frequency === 'monthly' && Number.isInteger(md) && md >= 1 && md <= 31 ? md : frequency === 'monthly' ? 31 : null,
    require_photo,
    min_photos: require_photo ? Math.max(1, min) : 0,
    sort: Number.isFinite(Number(b.sort)) ? Math.floor(Number(b.sort)) : 0,
    active: b.active !== false,
  }
}
