// 工作回報逾期未完成通知主管：每天在公司設定的整點（越南時間）找出「昨天到期仍未完成」的週期性工作與目標性工作（🎯），
// 1) 通知人事（站內通知必寫；Telegram／Email 依 hr_settings）；
// 2) 推播給該門市主管（hr_employees.managed_stores 含該門市、且已綁定 LINE／Zalo／Telegram／WhatsApp）。
import type { createAdminClient } from '@/lib/supabase/admin'
import { ownerClock } from '@/lib/shift/work-time'
import { addDays } from '@/lib/shift/time'
import { empStore } from '@/lib/shift/work-tasks'
import { computeCompletion, loadStatTasks } from '@/lib/shift/work-stats'
import { notifyHR } from '@/lib/hr/notify'
import { sendToEmployee, sendToGroups } from '@/lib/hr/channel-bind'
import { dueOn, loadOpenGoals, type Goal } from '@/lib/work/goals'

type Admin = ReturnType<typeof createAdminClient>
export const DEFAULT_OVERDUE_HOUR = 9
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`
type Missed = { task: string; name: string; stores: string[] }
const fmt = (list: Missed[], max = 30) => [
  ...list.slice(0, max).map(m => `• ${m.task} — ${m.name}${m.stores.length ? `（${m.stores.join('、')}）` : ''}`),
  ...(list.length > max ? [`…+${list.length - max}`] : []),
].join('\n')

/** 有啟用中週期性工作或已指派未完成目標工作的公司 */
export async function ownersWithWork(admin: Admin, ownerId?: string): Promise<string[]> {
  let q = admin.from('work_report_tasks').select('owner_id').eq('active', true)
  let g = admin.from('work_docs').select('hr_owner_id').eq('done', false).neq('employee_ids', '{}').not('hr_owner_id', 'is', null)
  if (ownerId) { q = q.eq('owner_id', ownerId); g = g.eq('hr_owner_id', ownerId) }
  const [{ data: a }, { data: b }] = await Promise.all([q, g])
  return [...new Set([...(a ?? []).map(r => r.owner_id as string), ...(b ?? []).map(r => r.hr_owner_id as string)])]
}

/** 目標工作 → 未完成明細（以目前在職的指派對象計） */
export function goalMissed(goals: Goal[], emps: { id: string; name: string; store: string }[]): Missed[] {
  return goals.flatMap(g => {
    const who = emps.filter(e => g.employee_ids.includes(e.id))
    return who.length ? [{ task: `🎯 ${g.title}`, name: who.map(e => e.name).join('、'), stores: [...new Set(who.map(e => e.store).filter(Boolean))] }] : []
  })
}

/** force＋ownerId＝手動「立即通知」 */
export async function runOverdueAlerts(admin: Admin, opts: { ownerId?: string; force?: boolean } = {}): Promise<{ owners: number; items: number; managers: number }> {
  const owners = await ownersWithWork(admin, opts.ownerId)
  let n = 0, items = 0, managers = 0
  for (const ownerId of owners) {
    const { today, hour } = await ownerClock(admin, ownerId)
    const date = addDays(today, -1)
    if (!opts.force) {
      const { data: st } = await admin.from('work_report_settings').select('overdue_enabled, overdue_hour, overdue_sent_on').eq('owner_id', ownerId).maybeSingle()
      if (!(st?.overdue_enabled ?? true) || (st?.overdue_hour ?? DEFAULT_OVERDUE_HOUR) !== hour || st?.overdue_sent_on === today) continue
      const { error } = await admin.from('work_report_settings').upsert({ owner_id: ownerId, overdue_sent_on: today }, { onConflict: 'owner_id' })
      if (error) continue
    }
    const [tasks, { data: emps }] = await Promise.all([
      loadStatTasks(admin, ownerId),
      admin.from('hr_employees').select('id, name, store, managed_stores').eq('owner_id', ownerId).eq('status', 'active'),
    ])
    const list = (emps ?? []).map(e => ({ id: e.id as string, name: String(e.name ?? ''), store: empStore(e) }))
    const stats = await computeCompletion(admin, ownerId, tasks, list, date, date)
    const missed: Missed[] = [...stats.missed, ...goalMissed(dueOn(await loadOpenGoals(admin, ownerId), date), list)]
    if (!missed.length) continue
    n++; items += missed.length

    await notifyHR(ownerId, {
      kind: 'work_report_overdue',
      title: `⏰ 工作回報逾期未完成 ${ddmm(date)}：${missed.length} 項`,
      body: fmt(missed),
    }).catch(() => {})

    // 門市主管：只收自己管理門市的逾期項目
    for (const m of emps ?? []) {
      const ms = Array.isArray(m.managed_stores) ? m.managed_stores.map(String) : []
      if (!ms.length) continue
      const mine = missed.filter(x => x.stores.some(s => ms.includes(s)))
      if (!mine.length) continue
      const text = `⏰ Công việc quá hạn chưa hoàn thành / 逾期未完成工作（${ddmm(date)}）\n${fmt(mine, 20)}`
      const ok = await sendToEmployee(admin, ownerId, m.id as string, text)
      if (ok.length) managers++
    }

    // 主管群組（選用）：門市群組收該門市項目，「全部門市」群組收全部
    const { data: st } = await admin.from('work_report_settings').select('remind_groups').eq('owner_id', ownerId).maybeSingle()
    if (st?.remind_groups ?? true) {
      const { data: groups } = await admin.from('hr_notify_groups').select('store').eq('owner_id', ownerId)
      for (const store of new Set((groups ?? []).map(g => (g.store as string | null) ?? ''))) {
        const list = store ? missed.filter(x => x.stores.includes(store)) : missed
        if (list.length) await sendToGroups(admin, ownerId, store || null, `⏰ Công việc quá hạn chưa hoàn thành / 逾期未完成工作（${ddmm(date)}）\n${fmt(list, 20)}`)
      }
    }
  }
  return { owners: n, items, managers }
}
