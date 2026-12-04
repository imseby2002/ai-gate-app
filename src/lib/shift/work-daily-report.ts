// 主管每日完成率報表：每天在公司設定的整點（越南時間）把當天完成率彙總推給人事／主管
// （站內通知必寫；Telegram／Email 依人事設定 hr_settings 開關）。
import type { createAdminClient } from '@/lib/supabase/admin'
import { todayVN } from '@/lib/shift/rules'
import { empStore } from '@/lib/shift/work-tasks'
import { computeCompletion, loadStatTasks, rate, type Tally } from '@/lib/shift/work-stats'
import { notifyHR } from '@/lib/hr/notify'
import { goalDue, loadOpenGoals, type Goal } from '@/lib/work/goals'
import { ownersWithWork } from '@/lib/shift/work-overdue'

type Admin = ReturnType<typeof createAdminClient>
export const DEFAULT_REPORT_HOUR = 21
const vnHour = () => new Date(Date.now() + 7 * 3600_000).getUTCHours()
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`
const pct = (t: Tally) => `${rate(t) ?? '—'}%（${t.done}/${t.expected}）`

export function buildDailyReport(date: string, s: Awaited<ReturnType<typeof computeCompletion>>, goals: (Goal & { names: string })[] = []) {
  const lines: string[] = s.total.expected ? [`整體完成率：${pct(s.total)}${s.total.late ? `，其中逾期完成 ${s.total.late}` : ''}`] : []
  if (s.stores.length > 1) lines.push('', '【各門市】', ...s.stores.map(x => `• ${x.store}：${pct(x)}`))
  const low = s.employees.filter(e => e.done < e.expected).sort((a, b) => (rate(a) ?? 0) - (rate(b) ?? 0)).slice(0, 15)
  if (low.length) lines.push('', '【未全部完成的員工】', ...low.map(e => `• ${e.name}${e.store ? `（${e.store}）` : ''}：${pct(e)}`))
  if (s.missed.length) {
    lines.push('', '【未完成項目】', ...s.missed.slice(0, 20).map(m => `• ${m.task} — ${m.name}`))
    if (s.missed.length > 20) lines.push(`…另 ${s.missed.length - 20} 項`)
  }
  if (goals.length) {
    lines.push('', `【目標工作：已到期未完成 ${goals.length} 項】`, ...goals.slice(0, 20).map(g => {
      const due = goalDue(g)!
      return `• 🎯 ${g.title} — ${g.names}（${due < date ? '逾期' : '今天到期'} ${ddmm(due)}）`
    }))
    if (goals.length > 20) lines.push(`…另 ${goals.length - 20} 項`)
  }
  return { title: `📊 工作回報 ${ddmm(date)} 完成率 ${rate(s.total) ?? '—'}%`, body: lines.join('\n') }
}

/** force＋ownerId＝手動「立即寄送」 */
export async function runDailyReports(admin: Admin, opts: { ownerId?: string; force?: boolean } = {}): Promise<{ sent: number }> {
  const today = todayVN()
  const hour = vnHour()
  const owners = await ownersWithWork(admin, opts.ownerId)
  let sent = 0
  for (const ownerId of owners) {
    if (!opts.force) {
      const { data: st } = await admin.from('work_report_settings').select('report_enabled, report_hour, report_sent_on').eq('owner_id', ownerId).maybeSingle()
      if (!(st?.report_enabled ?? true) || (st?.report_hour ?? DEFAULT_REPORT_HOUR) !== hour || st?.report_sent_on === today) continue
      // 先記錄再寄，避免重複
      const { error } = await admin.from('work_report_settings').upsert({ owner_id: ownerId, report_sent_on: today }, { onConflict: 'owner_id' })
      if (error) continue
    }
    const [tasks, { data: emps }] = await Promise.all([
      loadStatTasks(admin, ownerId),
      admin.from('hr_employees').select('id, name, store, managed_stores').eq('owner_id', ownerId).eq('status', 'active'),
    ])
    const list = (emps ?? []).map(e => ({ id: e.id as string, name: String(e.name ?? ''), store: empStore(e) }))
    const stats = await computeCompletion(admin, ownerId, tasks, list, today, today)
    const goals = (await loadOpenGoals(admin, ownerId))
      .filter(g => { const due = goalDue(g); return !!due && due <= today })
      .map(g => ({ ...g, names: list.filter(e => g.employee_ids.includes(e.id)).map(e => e.name).join('、') }))
      .filter(g => g.names)
      .sort((a, b) => a.deadline!.localeCompare(b.deadline!))
    if (!stats.total.expected && !goals.length) continue
    const { title, body } = buildDailyReport(today, stats, goals)
    await notifyHR(ownerId, { kind: 'work_report_daily', title, body }).catch(() => {})
    sent++
  }
  return { sent }
}
