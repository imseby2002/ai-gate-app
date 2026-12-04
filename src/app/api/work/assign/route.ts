// 目標性工作指派給公司員工（人事／管理者可指派全部；門市主管只能指派自己門市的員工）
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { activeEmployees, getWorkTaskContext } from '@/app/api/work-tasks/_ctx'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })

/** 使用者本身能存取這個工作項目（沿用 work_docs RLS） */
async function canSee(id: string) {
  const supabase = await createClient()
  const { data } = await supabase.from('work_docs').select('id').eq('id', id).maybeSingle()
  return !!data
}

// GET ?item=<id> → 可指派的員工與目前指派
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('item') ?? ''
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  if (!id || !(await canSee(id))) return deny(403)
  const [employees, { data: doc }] = await Promise.all([
    activeEmployees(ctx),
    ctx.admin.from('work_docs').select('hr_owner_id, employee_ids').eq('id', id).maybeSingle(),
  ])
  const same = !doc?.hr_owner_id || doc.hr_owner_id === ctx.ownerId
  return NextResponse.json({ employees, employee_ids: same ? (doc?.employee_ids ?? []) : [] })
}

// PUT { item_id, employee_ids }
export async function PUT(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const b = await req.json().catch(() => ({}))
  const id = String(b.item_id ?? '')
  if (!id || !(await canSee(id))) return deny(403)
  const allowed = new Set((await activeEmployees(ctx)).map(e => e.id))
  const { data: doc } = await ctx.admin.from('work_docs').select('hr_owner_id, employee_ids').eq('id', id).maybeSingle()
  if (doc?.hr_owner_id && doc.hr_owner_id !== ctx.ownerId) return deny(403)
  const wanted: string[] = Array.isArray(b.employee_ids) ? b.employee_ids.map(String) : []
  // 權限外的既有指派保留（門市主管看不到別店員工，不能把他們移除）
  const kept = ((doc?.employee_ids ?? []) as string[]).filter(e => !allowed.has(e))
  const ids = [...new Set([...kept, ...wanted.filter(e => allowed.has(e))])]
  const { error } = await ctx.admin.from('work_docs').update({ hr_owner_id: ids.length ? ctx.ownerId : null, employee_ids: ids }).eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true, employee_ids: ids })
}
