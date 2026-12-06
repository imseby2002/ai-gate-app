import { NextRequest, NextResponse } from 'next/server'
import { cleanTask, TASK_COLS, WORK_PHOTO_BUCKET, type WorkTask } from '@/lib/shift/work-tasks'
import { activeEmployees, canManage, getWorkTaskContext } from './_ctx'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })

// 工作清單＋在職員工＋門市清單（設定指派對象用）。?store= 只列該門市的工作
export async function GET(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const store = (req.nextUrl.searchParams.get('store') ?? '').trim()
  let q = ctx.admin.from('work_report_tasks').select(TASK_COLS).eq('owner_id', ctx.ownerId)
  if (store) q = q.eq('scope', 'store').eq('store', store)
  const [{ data, error }, employees] = await Promise.all([q.order('sort').order('created_at'), activeEmployees(ctx)])
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  const tasks = ((data ?? []) as WorkTask[]).filter(t => canManage(ctx, t))
  const stores = [...new Set(employees.map(e => e.store).filter(Boolean))].sort()
  return NextResponse.json({ tasks, employees, stores, full: ctx.full })
}

// 新增。body: { scope, store, employee_ids, shared, title, description, frequency, weekday, month_day, require_photo, min_photos, sort, active }
export async function POST(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const body = await req.json().catch(() => ({}))
  // 批次匯入：{ tasks: [...] }（最多 200 筆，每筆同單筆欄位）
  if (Array.isArray(body.tasks)) {
    const rows = body.tasks.slice(0, 200).map((x: Record<string, unknown>) => cleanTask(x))
      .filter((x: ReturnType<typeof cleanTask>) => x.title && !(x.scope === 'store' && !x.store) && !(x.scope === 'employees' && !x.employee_ids.length))
    if (!rows.length) return NextResponse.json({ error: 'no tasks' }, { status: 400 })
    if (rows.some((x: ReturnType<typeof cleanTask>) => !canManage(ctx, x))) return deny(403)
    const { data, error } = await ctx.admin.from('work_report_tasks').insert(rows.map((x: ReturnType<typeof cleanTask>) => ({ ...x, owner_id: ctx.ownerId }))).select('id')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ inserted: data?.length ?? 0 })
  }
  const t = cleanTask(body)
  if (!t.title) return NextResponse.json({ error: 'title required' }, { status: 400 })
  if (t.scope === 'store' && !t.store) return NextResponse.json({ error: 'store required' }, { status: 400 })
  if (t.scope === 'employees' && !t.employee_ids.length) return NextResponse.json({ error: 'employees required' }, { status: 400 })
  if (!canManage(ctx, t)) return deny(403)
  const { data, error } = await ctx.admin.from('work_report_tasks').insert({ ...t, owner_id: ctx.ownerId }).select(TASK_COLS).single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ task: data })
}

// 修改。body: { id, ...欄位 }
export async function PATCH(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const b = await req.json().catch(() => ({}))
  const { data: cur } = await ctx.admin.from('work_report_tasks').select('id, scope, store')
    .eq('id', String(b.id ?? '')).eq('owner_id', ctx.ownerId).maybeSingle()
  if (!cur) return NextResponse.json({ error: 'not found' }, { status: 404 })
  const t = cleanTask(b)
  if (!t.title) return NextResponse.json({ error: 'title required' }, { status: 400 })
  if (t.scope === 'store' && !t.store) return NextResponse.json({ error: 'store required' }, { status: 400 })
  if (t.scope === 'employees' && !t.employee_ids.length) return NextResponse.json({ error: 'employees required' }, { status: 400 })
  if (!canManage(ctx, cur) || !canManage(ctx, t)) return deny(403)
  const { data, error } = await ctx.admin.from('work_report_tasks')
    .update({ ...t, updated_at: new Date().toISOString() }).eq('id', cur.id).select(TASK_COLS).single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ task: data })
}

// 刪除。body: { id }（已提交的紀錄與照片一併刪除；只想停用請改 active=false）
export async function DELETE(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const { id } = await req.json().catch(() => ({}))
  const { data: cur } = await ctx.admin.from('work_report_tasks').select('id, scope, store')
    .eq('id', String(id ?? '')).eq('owner_id', ctx.ownerId).maybeSingle()
  if (!cur) return NextResponse.json({ error: 'not found' }, { status: 404 })
  if (!canManage(ctx, cur)) return deny(403)
  const { data: subs } = await ctx.admin.from('work_report_submissions').select('photos').eq('task_id', cur.id)
  const paths = (subs ?? []).flatMap(s => s.photos ?? [])
  const { error } = await ctx.admin.from('work_report_tasks').delete().eq('id', cur.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (paths.length) await ctx.admin.storage.from(WORK_PHOTO_BUCKET).remove(paths)
  return NextResponse.json({ ok: true })
}
