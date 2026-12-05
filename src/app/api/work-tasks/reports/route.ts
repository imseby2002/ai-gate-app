import { NextRequest, NextResponse } from 'next/server'
import { isDate } from '@/lib/shift/time'
import { ownerClock } from '@/lib/shift/work-time'
import { assignedTo, periodDue, periodStart, TASK_COLS, WORK_PHOTO_BUCKET, type WorkTask } from '@/lib/shift/work-tasks'
import { activeEmployees, canManage, getWorkTaskContext } from '../_ctx'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })
const SUB_COLS = 'id, task_id, period_start, employee_id, employee_name, store, note, photos, status, review_note, created_at'

// 某日的完成狀況：每項工作在該日所屬週期（日／週／月）的應做員工、提交與照片。?date=&store=
export async function GET(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const sp = req.nextUrl.searchParams
  const date = isDate(sp.get('date')) ? sp.get('date')! : (await ownerClock(ctx.admin, ctx.ownerId)).today
  const store = (sp.get('store') ?? '').trim()

  const [{ data: tasks, error }, allEmps, { data: chans }] = await Promise.all([
    ctx.admin.from('work_report_tasks').select(TASK_COLS).eq('owner_id', ctx.ownerId).order('sort').order('created_at'),
    activeEmployees(ctx),
    ctx.admin.from('hr_employee_channels').select('employee_id, channel').eq('owner_id', ctx.ownerId),
  ])
  const chanOf = new Map<string, string[]>()
  for (const c of chans ?? []) (chanOf.get(c.employee_id) ?? chanOf.set(c.employee_id, []).get(c.employee_id)!).push(c.channel)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  const emps = store ? allEmps.filter(e => e.store === store) : allEmps
  const list = ((tasks ?? []) as WorkTask[]).filter(t => canManage(ctx, t) && (!store || (t.scope === 'store' && t.store === store)))
  const periods = [...new Set(list.map(t => periodStart(t.frequency, date)))]
  const { data: subs } = list.length
    ? await ctx.admin.from('work_report_submissions').select(SUB_COLS)
      .eq('owner_id', ctx.ownerId).in('task_id', list.map(t => t.id)).in('period_start', periods)
    : { data: [] }

  const paths = (subs ?? []).flatMap(s => s.photos ?? [])
  const urls = new Map<string, string>()
  if (paths.length) {
    const { data: signed } = await ctx.admin.storage.from(WORK_PHOTO_BUCKET).createSignedUrls(paths, 3600)
    for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl)
  }

  const items = list.map(t => {
    const ps = periodStart(t.frequency, date)
    const submissions = (subs ?? []).filter(x => x.task_id === t.id && x.period_start === ps)
      .map(s => ({ ...s, photo_urls: (s.photos ?? []).map((p: string) => urls.get(p) ?? '') }))
    const assignees = emps.filter(e => assignedTo(t, e)).map(e => ({ id: e.id, name: e.name, store: e.store, channels: chanOf.get(e.id) ?? [] }))
    return { task: t, period_start: ps, due: periodDue(t, date), assignees, submissions }
  }).filter(i => i.task.active || i.submissions.length)
  return NextResponse.json({ date, items })
}

// 審核。body: { id, status: 'approved'|'rejected'|'submitted', review_note? }
// 退回＝員工可重新提交（覆蓋）；核准＝鎖定，員工不可撤回
export async function PATCH(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const b = await req.json().catch(() => ({}))
  const status = ['approved', 'rejected', 'submitted'].includes(b.status) ? b.status : null
  if (!status) return NextResponse.json({ error: 'bad status' }, { status: 400 })
  const { data: cur } = await ctx.admin.from('work_report_submissions').select('id, task_id')
    .eq('id', String(b.id ?? '')).eq('owner_id', ctx.ownerId).maybeSingle()
  if (!cur) return NextResponse.json({ error: 'not found' }, { status: 404 })
  const { data: task } = await ctx.admin.from('work_report_tasks').select('scope, store').eq('id', cur.task_id).maybeSingle()
  if (!task || !canManage(ctx, task)) return deny(403)
  const { error } = await ctx.admin.from('work_report_submissions').update({
    status, review_note: String(b.review_note ?? '').slice(0, 500),
    reviewed_at: status === 'submitted' ? null : new Date().toISOString(),
  }).eq('id', cur.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
