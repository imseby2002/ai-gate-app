// 工作回報完成率：依日期區間計算「到期的應做次數」與「已完成次數」（退回不算完成）。
// 每日工作每天到期；每週／每月工作在期限日到期。每人各自完成＝每位指派對象各一次；一人完成即可＝整組一次。
// 指派對象以目前在職員工、工作以目前啟用中且建立日（含）之後計算（離職者、停用工作不列入）。
import type { createAdminClient } from '@/lib/supabase/admin'
import { listDates } from '@/lib/shift/time'
import { assignedTo, periodDue, periodStart, TASK_COLS, type TaskEmployee, type WorkTask } from '@/lib/shift/work-tasks'

type Admin = ReturnType<typeof createAdminClient>
export const MAX_STAT_DAYS = 62

export interface Tally { expected: number; done: number; late: number }
export interface CompletionStats {
  from: string; to: string
  total: Tally
  days: (Tally & { date: string })[]
  employees: (Tally & { id: string; name: string; store: string })[]
  stores: (Tally & { store: string })[]
  tasks: (Tally & { id: string; title: string })[]
  missed: { date: string; task: string; name: string; stores: string[] }[] // 未完成明細（最多 200 筆）
}

export type StatTask = WorkTask & { created_at: string }
// ISO 時間 → 越南日期（提交日晚於期限＝逾期完成）
const vnDate = (iso: string) => new Date(new Date(iso).getTime() + 7 * 3600_000).toISOString().slice(0, 10)
const blank = (): Tally => ({ expected: 0, done: 0, late: 0 })
export const rate = (t: Tally) => (t.expected ? Math.round((t.done / t.expected) * 100) : null)

/** tasks／emps 由呼叫端依權限篩好 */
export async function computeCompletion(admin: Admin, ownerId: string, tasks: StatTask[], emps: TaskEmployee[], from: string, to: string): Promise<CompletionStats> {
  const dates = listDates(from, to).slice(0, MAX_STAT_DAYS)
  // 每個日期上到期的 (task, period)
  const occ: { date: string; t: WorkTask; ps: string }[] = []
  for (const date of dates) for (const t of tasks) {
    if (date >= vnDate(t.created_at) && periodDue(t, date) === date) occ.push({ date, t, ps: periodStart(t, date) })
  }
  const periods = [...new Set(occ.map(o => o.ps))]
  const ids = [...new Set(occ.map(o => o.t.id))]
  const subs: { task_id: string; period_start: string; employee_id: string; status: string; created_at: string }[] = []
  for (let i = 0; i < periods.length && ids.length; i += 100) {
    const { data } = await admin.from('work_report_submissions').select('task_id, period_start, employee_id, status, created_at')
      .eq('owner_id', ownerId).in('task_id', ids).in('period_start', periods.slice(i, i + 100))
    subs.push(...(data ?? []))
  }
  const valid = new Map<string, typeof subs>() // `${task}|${period}` → 有效提交
  for (const s of subs) if (s.status !== 'rejected') {
    const k = `${s.task_id}|${s.period_start}`
    ;(valid.get(k) ?? valid.set(k, []).get(k)!).push(s)
  }

  const total = blank()
  const byDay = new Map(dates.map(d => [d, blank()]))
  const byEmp = new Map(emps.map(e => [e.id, blank()]))
  const byStore = new Map<string, Tally>()
  const byTask = new Map(tasks.map(t => [t.id, blank()]))
  const missed: CompletionStats['missed'] = []
  const add = (t: Tally, done: boolean, late: boolean) => { t.expected++; if (done) t.done++; if (late) t.late++ }

  for (const { date, t, ps } of occ) {
    const list = [...(valid.get(`${t.id}|${ps}`) ?? [])].sort((a, b) => a.created_at.localeCompare(b.created_at))
    const need = Math.max(1, t.times ?? 1)
    const assignees = emps.filter(e => assignedTo(t, e))
    if (!assignees.length) continue
    if (t.shared) {
      // 第 times 筆有效提交＝完成（每期多次）
      const s = list[need - 1]
      const late = !!s && vnDate(s.created_at) > date
      add(total, !!s, late); add(byDay.get(date)!, !!s, late); add(byTask.get(t.id)!, !!s, late)
      // 一人完成即可：算給完成者；未完成則每位對象都記一筆未完成
      const owner = s ? assignees.find(a => a.id === s.employee_id) : null
      for (const a of owner ? [owner] : assignees) {
        add(byEmp.get(a.id)!, !!s, late)
        const st = byStore.get(a.store || '—') ?? byStore.set(a.store || '—', blank()).get(a.store || '—')!
        add(st, !!s, late)
      }
      if (!s && missed.length < 200) missed.push({ date, task: t.title, name: assignees.map(a => a.name).join('、'), stores: [...new Set(assignees.map(a => a.store).filter(Boolean))] })
      continue
    }
    for (const a of assignees) {
      const s = list.filter(x => x.employee_id === a.id)[need - 1]
      const late = !!s && vnDate(s.created_at) > date
      add(total, !!s, late); add(byDay.get(date)!, !!s, late); add(byTask.get(t.id)!, !!s, late); add(byEmp.get(a.id)!, !!s, late)
      const st = byStore.get(a.store || '—') ?? byStore.set(a.store || '—', blank()).get(a.store || '—')!
      add(st, !!s, late)
      if (!s && missed.length < 200) missed.push({ date, task: t.title, name: a.name, stores: a.store ? [a.store] : [] })
    }
  }

  return {
    from, to: dates[dates.length - 1] ?? to, total,
    days: dates.map(d => ({ date: d, ...byDay.get(d)! })),
    employees: emps.map(e => ({ id: e.id, name: e.name, store: e.store, ...byEmp.get(e.id)! })).filter(e => e.expected),
    stores: [...byStore].map(([store, t]) => ({ store, ...t })).sort((a, b) => a.store.localeCompare(b.store)),
    tasks: tasks.map(t => ({ id: t.id, title: t.title, ...byTask.get(t.id)! })).filter(t => t.expected),
    missed: missed.sort((a, b) => b.date.localeCompare(a.date)),
  }
}

/** 載入公司啟用中的工作（含建立時間） */
export async function loadStatTasks(admin: Admin, ownerId: string): Promise<StatTask[]> {
  const { data } = await admin.from('work_report_tasks').select(`${TASK_COLS}, created_at`).eq('owner_id', ownerId).eq('active', true).order('sort').order('created_at')
  return (data ?? []) as StatTask[]
}
