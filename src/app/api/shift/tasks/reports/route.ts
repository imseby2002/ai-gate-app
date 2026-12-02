import { NextRequest, NextResponse } from 'next/server'
import { getShiftContext, storeAllowed } from '@/lib/shift/scope'
import { isDate } from '@/lib/shift/time'
import { todayVN } from '@/lib/shift/rules'
import { periodDue, periodStart, WORK_PHOTO_BUCKET, type WorkTask } from '@/lib/shift/work-tasks'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })
const SUB_COLS = 'id, task_id, period_start, employee_id, employee_name, note, photos, status, review_note, reviewed_at, created_at'

// 某日的完成狀況：每項工作在該日所屬週期（日／週／月）的提交與照片。?store=&date=
export async function GET(req: NextRequest) {
  const ctx = await getShiftContext()
  if (!ctx.ok) return deny(ctx.status)
  const sp = req.nextUrl.searchParams
  const store = (sp.get('store') ?? '').trim()
  const date = isDate(sp.get('date')) ? sp.get('date')! : todayVN()
  if (!store) return NextResponse.json({ error: 'store required' }, { status: 400 })
  if (!storeAllowed(ctx, store)) return deny(403)

  const { data: tasks, error } = await ctx.admin.from('work_report_tasks')
    .select('id, store, title, description, frequency, weekday, month_day, require_photo, min_photos, sort, active')
    .eq('owner_id', ctx.ownerId).eq('store', store).order('sort').order('created_at')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  const list = (tasks ?? []) as WorkTask[]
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
    const s = (subs ?? []).find(x => x.task_id === t.id && x.period_start === ps)
    return {
      task: t, period_start: ps, due: periodDue(t, date),
      submission: s ? { ...s, photo_urls: (s.photos ?? []).map((p: string) => urls.get(p) ?? '') } : null,
    }
  }).filter(i => i.task.active || i.submission)
  return NextResponse.json({ date, items })
}

// 審核。body: { id, status: 'approved'|'rejected'|'submitted', review_note? }
// 退回＝員工可重新提交（覆蓋）；核准＝鎖定，員工不可撤回
export async function PATCH(req: NextRequest) {
  const ctx = await getShiftContext()
  if (!ctx.ok) return deny(ctx.status)
  const b = await req.json().catch(() => ({}))
  const status = ['approved', 'rejected', 'submitted'].includes(b.status) ? b.status : null
  if (!status) return NextResponse.json({ error: 'bad status' }, { status: 400 })
  const { data: cur } = await ctx.admin.from('work_report_submissions').select('id, store')
    .eq('id', String(b.id ?? '')).eq('owner_id', ctx.ownerId).maybeSingle()
  if (!cur) return NextResponse.json({ error: 'not found' }, { status: 404 })
  if (!storeAllowed(ctx, cur.store)) return deny(403)
  const { error } = await ctx.admin.from('work_report_submissions').update({
    status, review_note: String(b.review_note ?? '').slice(0, 500),
    reviewed_at: status === 'submitted' ? null : new Date().toISOString(),
  }).eq('id', cur.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
