import { NextRequest, NextResponse } from 'next/server'
import { getShiftContext, storeAllowed } from '@/lib/shift/scope'
import { cleanTask, WORK_PHOTO_BUCKET } from '@/lib/shift/work-tasks'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })
const COLS = 'id, store, title, description, frequency, weekday, month_day, require_photo, min_photos, sort, active'

// 門市固定工作清單。?store= 必填
export async function GET(req: NextRequest) {
  const ctx = await getShiftContext()
  if (!ctx.ok) return deny(ctx.status)
  const store = (req.nextUrl.searchParams.get('store') ?? '').trim()
  if (!store) return NextResponse.json({ error: 'store required' }, { status: 400 })
  if (!storeAllowed(ctx, store)) return deny(403)
  const { data, error } = await ctx.admin.from('work_report_tasks').select(COLS)
    .eq('owner_id', ctx.ownerId).eq('store', store).order('sort').order('created_at')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ tasks: data ?? [] })
}

// 新增。body: { store, title, description, frequency, weekday, month_day, require_photo, min_photos }
export async function POST(req: NextRequest) {
  const ctx = await getShiftContext()
  if (!ctx.ok) return deny(ctx.status)
  const b = await req.json().catch(() => ({}))
  const store = String(b.store ?? '').trim()
  if (!store || !storeAllowed(ctx, store)) return deny(403)
  const t = cleanTask(b)
  if (!t.title) return NextResponse.json({ error: 'title required' }, { status: 400 })
  const { data, error } = await ctx.admin.from('work_report_tasks')
    .insert({ ...t, owner_id: ctx.ownerId, store }).select(COLS).single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ task: data })
}

// 修改。body: { id, ...欄位 }
export async function PATCH(req: NextRequest) {
  const ctx = await getShiftContext()
  if (!ctx.ok) return deny(ctx.status)
  const b = await req.json().catch(() => ({}))
  const { data: cur } = await ctx.admin.from('work_report_tasks').select('id, store')
    .eq('id', String(b.id ?? '')).eq('owner_id', ctx.ownerId).maybeSingle()
  if (!cur) return NextResponse.json({ error: 'not found' }, { status: 404 })
  if (!storeAllowed(ctx, cur.store)) return deny(403)
  const t = cleanTask(b)
  if (!t.title) return NextResponse.json({ error: 'title required' }, { status: 400 })
  const { data, error } = await ctx.admin.from('work_report_tasks')
    .update({ ...t, updated_at: new Date().toISOString() }).eq('id', cur.id).select(COLS).single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ task: data })
}

// 刪除。body: { id }（已提交的紀錄一併刪除；只想停用請改 active=false）
export async function DELETE(req: NextRequest) {
  const ctx = await getShiftContext()
  if (!ctx.ok) return deny(ctx.status)
  const { id } = await req.json().catch(() => ({}))
  const { data: cur } = await ctx.admin.from('work_report_tasks').select('id, store')
    .eq('id', String(id ?? '')).eq('owner_id', ctx.ownerId).maybeSingle()
  if (!cur) return NextResponse.json({ error: 'not found' }, { status: 404 })
  if (!storeAllowed(ctx, cur.store)) return deny(403)
  const { data: subs } = await ctx.admin.from('work_report_submissions').select('photos').eq('task_id', cur.id)
  const paths = (subs ?? []).flatMap(s => s.photos ?? [])
  const { error } = await ctx.admin.from('work_report_tasks').delete().eq('id', cur.id)
  if (!error && paths.length) await ctx.admin.storage.from(WORK_PHOTO_BUCKET).remove(paths)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
