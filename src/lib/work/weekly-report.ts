// 目標工作每週報表：每週在公司設定的星期與整點（越南時間）把「上週（週一～週日）」目標工作完成率、
// 各員工、逾期未完成清單與「本週到期」清單寄給人事（站內通知必寫；Telegram／Email 依 hr_settings），
// 並附上週週期性工作完成率。
import type { createAdminClient } from '@/lib/supabase/admin'
import { todayVN } from '@/lib/shift/rules'
import { addDays, weekdayOf } from '@/lib/shift/time'
import { empStore } from '@/lib/shift/work-tasks'
import { computeCompletion, loadStatTasks, rate } from '@/lib/shift/work-stats'
import { ownersWithWork } from '@/lib/shift/work-overdue'
import { notifyHR } from '@/lib/hr/notify'
import { computeGoalStats, goalDue, loadOpenGoals, type GoalTally } from '@/lib/work/goals'

type Admin = ReturnType<typeof createAdminClient>
export const DEFAULT_WEEKLY_WEEKDAY = 1
export const DEFAULT_WEEKLY_HOUR = 9
const vnHour = () => new Date(Date.now() + 7 * 3600_000).getUTCHours()
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`
const pct = (t: GoalTally) => `${rate(t) ?? '—'}%（${t.done}/${t.expected}）`

/** 上週週一～週日 */
export function lastWeek(today: string) {
  const monday = addDays(today, -((weekdayOf(today) + 6) % 7))
  return { from: addDays(monday, -7), to: addDays(monday, -1), thisMonday: monday }
}

export async function buildWeeklyReport(admin: Admin, ownerId: string, today = todayVN()) {
  const { from, to, thisMonday } = lastWeek(today)
  const [tasks, { data: emps }, open] = await Promise.all([
    loadStatTasks(admin, ownerId),
    admin.from('hr_employees').select('id, name, store, managed_stores').eq('owner_id', ownerId).eq('status', 'active'),
    loadOpenGoals(admin, ownerId),
  ])
  const list = (emps ?? []).map(e => ({ id: e.id as string, name: String(e.name ?? ''), store: empStore(e) }))
  const [g, periodic] = await Promise.all([
    computeGoalStats(admin, ownerId, list, from, to, today),
    computeCompletion(admin, ownerId, tasks, list, from, to),
  ])
  const names = (ids: string[]) => list.filter(e => ids.includes(e.id)).map(e => e.name).join('、')
  // 本週（今天～本週日）到期、尚未完成
  const weekEnd = addDays(thisMonday, 6)
  const upcoming = open.map(x => ({ ...x, due: goalDue(x), who: names(x.employee_ids) }))
    .filter(x => x.due && x.due >= today && x.due <= weekEnd && x.who).sort((a, b) => a.due!.localeCompare(b.due!))
  // 目前仍逾期（期限早於今天）未完成
  const overdue = open.map(x => ({ ...x, due: goalDue(x), who: names(x.employee_ids) }))
    .filter(x => x.due && x.due < today && x.who).sort((a, b) => a.due!.localeCompare(b.due!))

  if (!g.items.length && !upcoming.length && !overdue.length && !periodic.total.expected) return null

  const lines: string[] = [`期間：${ddmm(from)}～${ddmm(to)}`]
  lines.push(`🎯 目標工作完成率：${pct(g.total)}${g.total.late ? `，其中逾期完成 ${g.total.late}` : ''}；進行中 ${g.open}`)
  if (periodic.total.expected) lines.push(`🔁 週期性工作完成率：${pct(periodic.total)}`)
  const low = g.employees.filter(e => e.done < e.expected).sort((a, b) => (rate(a) ?? 0) - (rate(b) ?? 0)).slice(0, 15)
  if (low.length) lines.push('', '【目標未全部完成的員工】', ...low.map(e => `• ${e.name}${e.store ? `（${e.store}）` : ''}：${pct(e)}`))
  if (overdue.length) {
    lines.push('', `【逾期未完成 ${overdue.length} 項】`, ...overdue.slice(0, 20).map(x => `• ${x.title} — ${x.who}（期限 ${ddmm(x.due!)}）`))
    if (overdue.length > 20) lines.push(`…另 ${overdue.length - 20} 項`)
  }
  if (upcoming.length) {
    lines.push('', `【本週到期 ${upcoming.length} 項】`, ...upcoming.slice(0, 20).map(x => `• ${x.title} — ${x.who}（${ddmm(x.due!)}）`))
    if (upcoming.length > 20) lines.push(`…另 ${upcoming.length - 20} 項`)
  }
  return { title: `📅 目標工作週報 ${ddmm(from)}～${ddmm(to)}：完成率 ${rate(g.total) ?? '—'}%`, body: lines.join('\n') }
}

/** force＋ownerId＝手動「立即寄送」 */
export async function runWeeklyReports(admin: Admin, opts: { ownerId?: string; force?: boolean } = {}): Promise<{ sent: number }> {
  const today = todayVN()
  const hour = vnHour()
  const owners = await ownersWithWork(admin, opts.ownerId)
  let sent = 0
  for (const ownerId of owners) {
    if (!opts.force) {
      const { data: st } = await admin.from('work_report_settings').select('weekly_enabled, weekly_weekday, weekly_hour, weekly_sent_on').eq('owner_id', ownerId).maybeSingle()
      if (!(st?.weekly_enabled ?? true) || (st?.weekly_weekday ?? DEFAULT_WEEKLY_WEEKDAY) !== weekdayOf(today)
        || (st?.weekly_hour ?? DEFAULT_WEEKLY_HOUR) !== hour || st?.weekly_sent_on === today) continue
      const { error } = await admin.from('work_report_settings').upsert({ owner_id: ownerId, weekly_sent_on: today }, { onConflict: 'owner_id' })
      if (error) continue
    }
    const r = await buildWeeklyReport(admin, ownerId, today)
    if (!r) continue
    await notifyHR(ownerId, { kind: 'work_report_weekly', ...r }).catch(() => {})
    sent++
  }
  return { sent }
}
