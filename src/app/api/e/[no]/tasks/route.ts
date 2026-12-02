import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'crypto'
import { portalEmployee } from '../_auth'
import { todayVN } from '@/lib/shift/rules'
import { MAX_PHOTOS, MAX_PHOTO_SIZE, periodDue, periodStart, WORK_PHOTO_BUCKET, type WorkTask } from '@/lib/shift/work-tasks'

type Ctx = { params: Promise<{ no: string }> }
const SUB_COLS = 'id, task_id, period_start, employee_id, employee_name, note, photos, status, review_note, created_at'

// 員工所屬門市今天要做的工作（每日＝今天；每週＝本週；每月＝本月）與完成狀態
export async function GET(req: NextRequest, { params }: Ctx) {
  const { no } = await params
  const ctx = await portalEmployee(req, decodeURIComponent(no))
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { admin, company, emp } = ctx
  const store = String(emp.store ?? '').trim()
  const today = todayVN()
  if (!store) return NextResponse.json({ store: '', today, items: [] })

  const { data: tasks } = await admin.from('work_report_tasks')
    .select('id, store, title, description, frequency, weekday, month_day, require_photo, min_photos, sort, active')
    .eq('owner_id', company.ownerId).eq('store', store).eq('active', true).order('sort').order('created_at')
  const list = (tasks ?? []) as WorkTask[]
  const periods = [...new Set(list.map(t => periodStart(t.frequency, today)))]
  const { data: subs } = list.length
    ? await admin.from('work_report_submissions').select(SUB_COLS)
      .eq('owner_id', company.ownerId).in('task_id', list.map(t => t.id)).in('period_start', periods)
    : { data: [] }
  const paths = (subs ?? []).flatMap(s => s.photos ?? [])
  const urls = new Map<string, string>()
  if (paths.length) {
    const { data: signed } = await admin.storage.from(WORK_PHOTO_BUCKET).createSignedUrls(paths, 3600)
    for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl)
  }
  const items = list.map(t => {
    const ps = periodStart(t.frequency, today)
    const s = (subs ?? []).find(x => x.task_id === t.id && x.period_start === ps)
    return {
      task: t, period_start: ps, due: periodDue(t, today),
      submission: s ? {
        id: s.id, employee_name: s.employee_name, note: s.note, status: s.status, review_note: s.review_note,
        created_at: s.created_at, mine: s.employee_id === emp.id,
        photo_urls: (s.photos ?? []).map((p: string) => urls.get(p) ?? ''),
      } : null,
    }
  })
  return NextResponse.json({ store, today, items })
}

// 勾選完成並上傳照片（multipart：task_id, note, photos[]）。同週期已提交且未退回者不可重複提交
export async function POST(req: NextRequest, { params }: Ctx) {
  const { no } = await params
  const ctx = await portalEmployee(req, decodeURIComponent(no))
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { admin, company, emp } = ctx
  const form = await req.formData().catch(() => null)
  if (!form) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const taskId = String(form.get('task_id') ?? '')
  const note = String(form.get('note') ?? '').trim().slice(0, 1000)
  const files = form.getAll('photos').filter((f): f is File => f instanceof File && f.size > 0)

  const { data: task } = await admin.from('work_report_tasks')
    .select('id, store, frequency, require_photo, min_photos, active')
    .eq('id', taskId).eq('owner_id', company.ownerId).maybeSingle()
  if (!task || !task.active || task.store !== String(emp.store ?? '').trim()) {
    return NextResponse.json({ error: 'Không tìm thấy công việc / 找不到此工作' }, { status: 404 })
  }
  if (files.length > MAX_PHOTOS) return NextResponse.json({ error: `Tối đa ${MAX_PHOTOS} ảnh / 最多 ${MAX_PHOTOS} 張照片` }, { status: 400 })
  if (task.require_photo && files.length < Math.max(1, task.min_photos)) {
    return NextResponse.json({ error: `Cần ít nhất ${Math.max(1, task.min_photos)} ảnh / 至少需 ${Math.max(1, task.min_photos)} 張照片` }, { status: 400 })
  }
  if (files.some(f => f.size > MAX_PHOTO_SIZE)) return NextResponse.json({ error: 'Ảnh quá 10MB / 照片超過 10MB' }, { status: 400 })
  if (files.some(f => f.type && !f.type.startsWith('image/'))) return NextResponse.json({ error: 'Chỉ nhận ảnh / 只接受照片' }, { status: 400 })

  const ps = periodStart(task.frequency, todayVN())
  const { data: cur } = await admin.from('work_report_submissions').select('id, status, photos')
    .eq('task_id', task.id).eq('period_start', ps).maybeSingle()
  if (cur && cur.status !== 'rejected') return NextResponse.json({ error: 'Đã có người hoàn thành / 此工作本期已完成' }, { status: 409 })

  const paths: string[] = []
  for (const f of files) {
    const ext = (f.name.split('.').pop() ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'jpg'
    const path = `${company.ownerId}/${task.id}/${ps}/${randomUUID()}.${ext}`
    const { error } = await admin.storage.from(WORK_PHOTO_BUCKET)
      .upload(path, Buffer.from(await f.arrayBuffer()), { contentType: f.type || 'image/jpeg', upsert: false })
    if (error) {
      if (paths.length) await admin.storage.from(WORK_PHOTO_BUCKET).remove(paths)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    paths.push(path)
  }

  const row = {
    owner_id: company.ownerId, task_id: task.id, store: task.store, period_start: ps,
    employee_id: emp.id, employee_name: emp.name ?? '', note, photos: paths,
    status: 'submitted', review_note: '', reviewed_at: null, created_at: new Date().toISOString(),
  }
  const { error } = cur
    ? await admin.from('work_report_submissions').update(row).eq('id', cur.id)
    : await admin.from('work_report_submissions').insert(row)
  if (error) {
    await admin.storage.from(WORK_PHOTO_BUCKET).remove(paths)
    const dup = error.code === '23505'
    return NextResponse.json({ error: dup ? 'Đã có người hoàn thành / 此工作本期已完成' : error.message }, { status: dup ? 409 : 500 })
  }
  if (cur?.photos?.length) await admin.storage.from(WORK_PHOTO_BUCKET).remove(cur.photos)
  return NextResponse.json({ ok: true })
}

// 撤回自己本期提交（尚未核准）。body: { id }
export async function DELETE(req: NextRequest, { params }: Ctx) {
  const { no } = await params
  const ctx = await portalEmployee(req, decodeURIComponent(no))
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { admin, company, emp } = ctx
  const { id } = await req.json().catch(() => ({}))
  const { data: s } = await admin.from('work_report_submissions').select('id, employee_id, status, photos')
    .eq('id', String(id ?? '')).eq('owner_id', company.ownerId).maybeSingle()
  if (!s || s.employee_id !== emp.id) return NextResponse.json({ error: 'not found' }, { status: 404 })
  if (s.status === 'approved') return NextResponse.json({ error: 'Đã được duyệt / 已核准，不可撤回' }, { status: 403 })
  await admin.from('work_report_submissions').delete().eq('id', s.id)
  if (s.photos?.length) await admin.storage.from(WORK_PHOTO_BUCKET).remove(s.photos)
  return NextResponse.json({ ok: true })
}
