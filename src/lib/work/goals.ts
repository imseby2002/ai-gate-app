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
