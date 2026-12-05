import { NextRequest, NextResponse } from 'next/server'
import { addDays, isDate } from '@/lib/shift/time'
import { ownerClock } from '@/lib/shift/work-time'
import { computeCompletion, loadStatTasks, MAX_STAT_DAYS } from '@/lib/shift/work-stats'
import { computeGoalStats } from '@/lib/work/goals'
import { activeEmployees, canManage, getWorkTaskContext } from '../_ctx'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })

// 完成率報表（週期性工作＋目標工作）。?from=&to=（預設近 7 天，最多 62 天）&store=
export async function GET(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const sp = req.nextUrl.searchParams
  const { today } = await ownerClock(ctx.admin, ctx.ownerId)
  let to = isDate(sp.get('to')) ? sp.get('to')! : today
  if (to > today) to = today
  let from = isDate(sp.get('from')) ? sp.get('from')! : addDays(to, -6)
  if (from > to) from = to
  if (from < addDays(to, -(MAX_STAT_DAYS - 1))) from = addDays(to, -(MAX_STAT_DAYS - 1))
  const store = (sp.get('store') ?? '').trim()

  const [tasks, emps] = await Promise.all([loadStatTasks(ctx.admin, ctx.ownerId), activeEmployees(ctx)])
  const scopedTasks = tasks.filter(t => canManage(ctx, t))
  const scopedEmps = store ? emps.filter(e => e.store === store) : emps
  const [stats, goals] = await Promise.all([
    computeCompletion(ctx.admin, ctx.ownerId, scopedTasks, scopedEmps, from, to),
    computeGoalStats(ctx.admin, ctx.ownerId, scopedEmps, from, to, today),
  ])
  return NextResponse.json({ ...stats, goals, storeOptions: [...new Set(emps.map(e => e.store).filter(Boolean))].sort() })
}
