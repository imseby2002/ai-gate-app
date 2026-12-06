// 員工專區：指派給我的目標性工作（/work 工作項目）— 檢視、回報進度、標記完成
import { NextRequest, NextResponse } from 'next/server'
import { portalEmployee } from '../_auth'
import { GOAL_COLS, type Goal } from '@/lib/work/goals'

type Ctx = { params: Promise<{ no: string }> }
const RECENT_DONE_DAYS = 7

export async function GET(req: NextRequest, { params }: Ctx) {
  const { no } = await params
  const ctx = await portalEmployee(req, decodeURIComponent(no))
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { admin, company, emp } = ctx
  const since = new Date(Date.now() - RECENT_DONE_DAYS * 86400_000).toISOString()
  const { data } = await admin.from('work_docs').select(GOAL_COLS)
    .eq('hr_owner_id', company.ownerId).contains('employee_ids', [emp.id])
    .or(`done.eq.false,done_at.gte.${since}`).order('deadline', { ascending: true, nullsFirst: false }).limit(100)
  const goals = (data ?? []) as Goal[]
  const ids = goals.map(g => g.id)
  const { data: reports } = ids.length
    ? await admin.from('work_comments').select('id, item_id, author_name, content, kind, url, file_name, created_at')
      .in('item_id', ids).order('created_at', { ascending: false }).limit(300)
    : { data: [] }
  return NextResponse.json({
    goals: goals.map(g => ({
      id: g.id, title: g.title, status: g.status, done: g.done, deadline: g.deadline, done_at: g.done_at,
      reports: (reports ?? []).filter(r => r.item_id === g.id).slice(0, 5),
    })),
  })
}

// POST { item_id, action: 'report', content } | { item_id, action: 'done', done: boolean }
export async function POST(req: NextRequest, { params }: Ctx) {
  const { no } = await params
  const ctx = await portalEmployee(req, decodeURIComponent(no))
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { admin, company, emp } = ctx
  const b = await req.json().catch(() => ({}))
  const { data: g } = await admin.from('work_docs').select('id, user_id, hr_owner_id, employee_ids, done')
    .eq('id', String(b.item_id ?? '')).maybeSingle()
  if (!g || g.hr_owner_id !== company.ownerId || !(g.employee_ids ?? []).includes(emp.id)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  const name = String(emp.name ?? '')
  if (b.action === 'report') {
    const content = String(b.content ?? '').trim().slice(0, 2000)
    if (!content) return NextResponse.json({ error: 'empty' }, { status: 400 })
    // 員工沒有登入帳號：以公司擁有者名義寫入，作者名稱標示員工
    const { error } = await admin.from('work_comments').insert({
      item_id: g.id, owner_id: g.user_id, author_id: company.ownerId, author_name: `${name}（員工）`, content, kind: 'text',
    })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    await admin.from('work_docs').update({ updated_at: new Date().toISOString() }).eq('id', g.id)
    return NextResponse.json({ ok: true })
  }
  if (b.action === 'done') {
    const done = b.done !== false
    const { error } = await admin.from('work_docs').update({
      done, done_at: done ? new Date().toISOString() : null, done_by_employee: done ? emp.id : null, updated_at: new Date().toISOString(),
    }).eq('id', g.id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    if (done) {
      await admin.from('work_comments').insert({
        item_id: g.id, owner_id: g.user_id, author_id: company.ownerId, author_name: `${name}（員工）`, content: '✅ 已完成', kind: 'text',
      })
    }
    return NextResponse.json({ ok: true })
  }
  return NextResponse.json({ error: 'bad action' }, { status: 400 })
}
