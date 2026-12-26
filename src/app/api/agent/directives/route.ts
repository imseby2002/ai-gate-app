import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hasModuleAccess } from '@/lib/module-access'
import { getBalance } from '@/lib/skills/billing'
import { resolveMissionOwner } from '@/lib/agents/missions'
import { assertDirectiveEntitled, generateDirectivePlan } from '@/lib/agents/directives'

export const maxDuration = 300

async function auth() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { res: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  if (!await hasModuleAccess(supabase, user.id, 'agent')) {
    return { res: NextResponse.json({ error: '尚未開通 Agent 模組' }, { status: 403 }) }
  }
  const admin = createAdminClient()
  return { user, admin, ownerId: await resolveMissionOwner(admin, user.id) }
}

// 目前切換公司的總經理任務（含子任務摘要）
export async function GET() {
  const a = await auth()
  if (a.res) return a.res
  const { data: directives, error } = await a.admin
    .from('agent_directives')
    .select('*')
    .eq('user_id', a.user.id)
    .eq('owner_id', a.ownerId)
    .order('created_at', { ascending: false })
    .limit(20)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  const ids = (directives ?? []).map(d => d.id as string)
  const { data: missions } = ids.length
    ? await a.admin.from('agent_missions')
      .select('id, directive_id, role_id, objective, status, budget_amount, budget_spent, kpis, last_error, created_at')
      .in('directive_id', ids)
      .order('created_at')
    : { data: [] }
  const { data: roles } = await a.admin.from('agent_roles').select('id, label').or(`owner_id.is.null,owner_id.eq.${a.ownerId}`)
  return NextResponse.json({ directives: directives ?? [], missions: missions ?? [], roles: roles ?? [] })
}

// 下達指示並產出董事會計畫書：{ directive, budgetAmount, budgetCurrency?, deadline? }
export async function POST(req: NextRequest) {
  const a = await auth()
  if (a.res) return a.res
  const b = await req.json().catch(() => ({}))
  const directive = String(b.directive ?? '').trim().slice(0, 2000)
  const budgetAmount = Number(b.budgetAmount)
  const budgetCurrency = String(b.budgetCurrency ?? 'TWD').trim().toUpperCase().slice(0, 8) || 'TWD'
  const deadline = /^\d{4}-\d{2}-\d{2}$/.test(String(b.deadline ?? '')) ? String(b.deadline) : null
  if (!directive) return NextResponse.json({ error: '請填寫指示' }, { status: 400 })
  if (!Number.isFinite(budgetAmount) || budgetAmount < 0) return NextResponse.json({ error: '預算需為 0 以上的數字' }, { status: 400 })
  try {
    await assertDirectiveEntitled(a.user.id)
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 403 })
  }
  if (await getBalance(a.user.id) <= 0) return NextResponse.json({ error: '點數餘額不足' }, { status: 402 })

  const { data: row, error } = await a.admin.from('agent_directives').insert({
    user_id: a.user.id,
    owner_id: a.ownerId,
    directive,
    budget_amount: budgetAmount,
    budget_currency: budgetCurrency,
    deadline,
    status: 'planning',
  }).select('id').single()
  if (error || !row) return NextResponse.json({ error: error?.message ?? '建立失敗' }, { status: 500 })

  try {
    const planned = await generateDirectivePlan(row.id as string)
    return NextResponse.json({ directive: planned })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e), directiveId: row.id }, { status: 500 })
  }
}
