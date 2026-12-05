// 工作回報未完成提醒：每小時排程檢查各公司設定的提醒整點（越南時間），
// 對已綁定 LINE／Zalo／Telegram／WhatsApp 的員工推送「今天到期或已逾期、尚未完成」的工作；
// 同時彙整副本給直屬主管（managed_stores 含該員工門市），以及選用的主管群組。
import type { createAdminClient } from '@/lib/supabase/admin'
import { ownerClock } from '@/lib/shift/work-time'
import { assignedTo, empStore, periodDue, periodStart, TASK_COLS, type WorkTask } from '@/lib/shift/work-tasks'
import { sendToEmployee, sendToGroups } from '@/lib/hr/channel-bind'
import { companySlugForOwner } from '@/lib/company/fromHost'
import { dueBy, goalDue, loadOpenGoals } from '@/lib/work/goals'

type Admin = ReturnType<typeof createAdminClient>
export const DEFAULT_REMIND_HOURS = [17]
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`

interface RunOpts { ownerId?: string; force?: boolean }

/** force＝手動「立即提醒」：不看整點、不看今日是否已發 */
export async function runWorkReminders(admin: Admin, opts: RunOpts = {}): Promise<{ owners: number; employees: number; sent: number }> {
  let tq = admin.from('work_report_tasks').select(`owner_id, ${TASK_COLS}`).eq('active', true)
  if (opts.ownerId) tq = tq.eq('owner_id', opts.ownerId)
  let gq = admin.from('work_docs').select('hr_owner_id').eq('done', false).neq('employee_ids', '{}').not('hr_owner_id', 'is', null)
  if (opts.ownerId) gq = gq.eq('hr_owner_id', opts.ownerId)
  const [{ data: allTasks }, { data: goalOwners }] = await Promise.all([tq, gq])
  const byOwner = new Map<string, WorkTask[]>()
  for (const g of goalOwners ?? []) if (!byOwner.has(g.hr_owner_id)) byOwner.set(g.hr_owner_id, [])
  for (const t of (allTasks ?? []) as (WorkTask & { owner_id: string })[]) {
    (byOwner.get(t.owner_id) ?? byOwner.set(t.owner_id, []).get(t.owner_id)!).push(t)
  }

  let owners = 0, employees = 0, sent = 0
  for (const [ownerId, tasks] of byOwner) {
    const { today, hour } = await ownerClock(admin, ownerId)
    const { data: st } = await admin.from('work_report_settings').select('remind_enabled, remind_hours, remind_managers, remind_groups').eq('owner_id', ownerId).maybeSingle()
    if (!opts.force) {
      const enabled = st?.remind_enabled ?? true
      const hours: number[] = st?.remind_hours ?? DEFAULT_REMIND_HOURS
      if (!enabled || !hours.includes(hour)) continue
    }
    const toManagers = st?.remind_managers ?? true
    const toGroups = st?.remind_groups ?? true
    owners++

    // 有綁定通訊帳號的員工本人收提醒；主管副本／群組則涵蓋全部在職員工
    const [{ data: chans }, { count: groupCount }] = await Promise.all([
      admin.from('hr_employee_channels').select('employee_id').eq('owner_id', ownerId),
      admin.from('hr_notify_groups').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId),
    ])
    const bound = new Set((chans ?? []).map(c => c.employee_id as string))
    if (!bound.size && !(toGroups && groupCount)) continue
    const { data: emps } = await admin.from('hr_employees').select('id, name, store, managed_stores, attendance_no, status')
      .eq('owner_id', ownerId).eq('status', 'active')
    if (!emps?.length) continue

    // 今天到期或已逾期的週期
    const due = tasks.map(t => ({ t, ps: periodStart(t.frequency, today), due: periodDue(t, today) })).filter(x => x.due <= today)
    // 目標性工作：期限（含）已到且未完成
    const goals = dueBy(await loadOpenGoals(admin, ownerId), today)
    if (!due.length && !goals.length) continue
    const { data: subs } = due.length
      ? await admin.from('work_report_submissions').select('task_id, period_start, employee_id, status')
        .eq('owner_id', ownerId).in('task_id', due.map(x => x.t.id)).in('period_start', [...new Set(due.map(x => x.ps))])
      : { data: [] }
    const valid = (subs ?? []).filter(s => s.status !== 'rejected')

    const slug = await companySlugForOwner(ownerId).catch(() => null)
    const digest: { store: string; name: string; items: string[] }[] = [] // 給主管／群組的彙整
    for (const e of emps) {
      const me = { id: e.id as string, name: String(e.name ?? ''), store: empStore(e) }
      const pending = due.filter(({ t, ps }) => {
        if (!assignedTo(t, me)) return false
        const done = valid.filter(s => s.task_id === t.id && s.period_start === ps)
        return t.shared ? done.length === 0 : !done.some(s => s.employee_id === me.id)
      })
      const myGoals = goals.filter(g => g.employee_ids.includes(me.id))
      if (!pending.length && !myGoals.length) continue
      const goalLines = myGoals.map(g => { const d = goalDue(g)!; return `• 🎯 ${g.title}（${d < today ? 'Quá hạn / 已逾期' : 'Hạn / 期限'} ${ddmm(d)}）` })
      const lines = pending.map(({ t, due: d }) => `• ${t.title}${t.frequency !== 'daily' ? `（${d < today ? 'Quá hạn / 已逾期' : 'Hạn / 期限'} ${ddmm(d)}）` : ''}`)
      digest.push({ store: me.store, name: me.name, items: [...lines, ...goalLines] })
      if (!bound.has(me.id)) continue

      if (!opts.force) {
        const { error } = await admin.from('work_report_reminder_log').insert({ owner_id: ownerId, employee_id: me.id, sent_on: today, hour })
        if (error) continue // 已發過（主鍵衝突）
      }
      employees++
      const link = slug && e.attendance_no ? `\nhttps://${slug}.im-tourist.com/e/${encodeURIComponent(String(e.attendance_no))}#tasks` : ''
      const text = `🔔 ${me.name} — Nhắc nhở công việc chưa hoàn thành / 工作未完成提醒（${ddmm(today)}）\n${[...lines, ...goalLines].join('\n')}\n\nVui lòng hoàn thành và gửi ảnh. / 請完成後拍照回報。${link}`
      const ok = await sendToEmployee(admin, ownerId, me.id, text)
      sent += ok.length
    }
    if (!digest.length) continue

    // 主管副本／群組：同一天同時段只發一次（手動「立即提醒」一律發）
    const head = `🔔 Nhắc nhở công việc chưa hoàn thành / 工作未完成提醒（${ddmm(today)}）`
    const fmtDigest = (list: typeof digest) => list.map(d => `【${d.name}${d.store ? `（${d.store}）` : ''}】\n${d.items.join('\n')}`).join('\n\n')
    if (toManagers && (opts.force || await firstSendThisHour(admin, ownerId, today, hour))) {
      for (const m of emps) {
        const ms = Array.isArray(m.managed_stores) ? m.managed_stores.map(String) : []
        if (!ms.length || !bound.has(m.id as string)) continue
        const mine = digest.filter(d => d.store && ms.includes(d.store) && d.name !== m.name)
        if (!mine.length) continue
        const ok = await sendToEmployee(admin, ownerId, m.id as string, `${head}\n${fmtDigest(mine)}`)
        sent += ok.length
      }
    }
    if (toGroups && groupCount && (opts.force || await firstSendThisHour(admin, ownerId, today, hour, 'group'))) {
      const { data: groups } = await admin.from('hr_notify_groups').select('store').eq('owner_id', ownerId)
      for (const store of new Set((groups ?? []).map(g => (g.store as string | null) ?? ''))) {
        const list = store ? digest.filter(d => d.store === store) : digest
        if (!list.length) continue
        sent += await sendToGroups(admin, ownerId, store || null, `${head}\n${fmtDigest(list)}`)
      }
    }
  }
  return { owners, employees, sent }
}

async function firstSendThisHour(admin: Admin, ownerId: string, today: string, hour: number, kind: 'mgr' | 'group' = 'mgr'): Promise<boolean> {
  const { error } = await admin.from('work_report_digest_log').insert({ owner_id: ownerId, kind, sent_on: today, hour })
  return !error
}
