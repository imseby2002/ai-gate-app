// 目標性工作（/work 的 work_docs）指派給公司員工：員工專區「我的工作」、提醒、逾期通知、主管報表共用。
// 期限以越南日期判斷（deadline 為 timestamptz）。
import type { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>
export const GOAL_COLS = 'id, parent_id, title, status, done, deadline, employee_ids, done_at, done_by_employee, updated_at'

export interface Goal {
  id: string; parent_id: string | null; title: string; status: string; done: boolean
  deadline: string | null; employee_ids: string[]; done_at: string | null; done_by_employee: string | null; updated_at: string
}

/** timestamptz → 越南日期 */
export const vnDateOf = (iso: string) => new Date(new Date(iso).getTime() + 7 * 3600_000).toISOString().slice(0, 10)
export const goalDue = (g: Pick<Goal, 'deadline'>) => (g.deadline ? vnDateOf(g.deadline) : null)

/** 公司已指派員工、尚未完成的目標工作 */
export async function loadOpenGoals(admin: Admin, ownerId: string): Promise<Goal[]> {
  const { data } = await admin.from('work_docs').select(GOAL_COLS)
    .eq('hr_owner_id', ownerId).eq('done', false).neq('employee_ids', '{}')
  return (data ?? []) as Goal[]
}

/** 期限（越南日期）≤ date 且未完成 */
export const dueBy = (goals: Goal[], date: string) => goals.filter(g => { const d = goalDue(g); return !!d && d <= date })
/** 期限剛好是 date 且未完成 */
export const dueOn = (goals: Goal[], date: string) => goals.filter(g => goalDue(g) === date)

// ── 完成率統計：期限（越南日期）落在區間內的目標工作 ──
export interface GoalTally { expected: number; done: number; late: number }
export type GoalState = 'ontime' | 'late' | 'overdue' | 'pending'
export interface GoalStats {
  total: GoalTally
  employees: (GoalTally & { id: string; name: string; store: string })[]
  items: { id: string; title: string; due: string; state: GoalState; names: string; done_at: string | null }[]
  open: number // 進行中（期限在區間後或未設期限）
}

/** emps 由呼叫端依權限／門市篩好；只統計有指派到這些員工的目標 */
export async function computeGoalStats(admin: Admin, ownerId: string, emps: { id: string; name: string; store: string }[], from: string, to: string, today: string): Promise<GoalStats> {
  const blank = (): GoalTally => ({ expected: 0, done: 0, late: 0 })
  const ids = new Set(emps.map(e => e.id))
  const [{ data: inRange }, { data: openRows }] = await Promise.all([
    admin.from('work_docs').select(GOAL_COLS).eq('hr_owner_id', ownerId).neq('employee_ids', '{}')
      .gte('deadline', `${from}T00:00:00+07:00`).lte('deadline', `${to}T23:59:59.999+07:00`).limit(2000),
    admin.from('work_docs').select('id, employee_ids, deadline').eq('hr_owner_id', ownerId).eq('done', false).neq('employee_ids', '{}')
      .or(`deadline.is.null,deadline.gt.${to}T23:59:59.999+07:00`).limit(2000),
  ])
  const total = blank()
  const byEmp = new Map(emps.map(e => [e.id, blank()]))
  const items: GoalStats['items'] = []
  for (const g of (inRange ?? []) as Goal[]) {
    const who = emps.filter(e => g.employee_ids.includes(e.id))
    if (!who.length) continue
    const due = goalDue(g)!
    const doneDay = g.done ? vnDateOf(g.done_at ?? g.updated_at) : null
    const late = !!doneDay && doneDay > due
    const state: GoalState = g.done ? (late ? 'late' : 'ontime') : due < today ? 'overdue' : 'pending'
    // 未到期（今天到期且未完成）不列入應完成
    if (state !== 'pending') {
      for (const t of [total, ...who.map(e => byEmp.get(e.id)!)]) { t.expected++; if (g.done) t.done++; if (late) t.late++ }
    }
    items.push({ id: g.id, title: g.title, due, state, names: who.map(e => e.name).join('、'), done_at: g.done_at })
  }
  const order: Record<GoalState, number> = { overdue: 0, pending: 1, late: 2, ontime: 3 }
  return {
    total,
    employees: emps.map(e => ({ ...e, ...byEmp.get(e.id)! })).filter(e => e.expected),
    items: items.sort((a, b) => order[a.state] - order[b.state] || a.due.localeCompare(b.due)).slice(0, 300),
    open: (openRows ?? []).filter(g => (g.employee_ids as string[]).some(i => ids.has(i))).length,
  }
}
