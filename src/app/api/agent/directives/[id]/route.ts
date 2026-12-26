import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hasModuleAccess } from '@/lib/module-access'
import { getBalance } from '@/lib/skills/billing'
import {
  approveDirective, cancelDirective, generateDirectivePlan, loadDirective, pauseDirective, resumeDirective,
} from '@/lib/agents/directives'

export const maxDuration = 300

// 動作：{ action: 'approve' | 'replan' | 'pause' | 'resume' | 'cancel', feedback? }
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!await hasModuleAccess(supabase, user.id, 'agent')) {
    return NextResponse.json({ error: '尚未開通 Agent 模組' }, { status: 403 })
  }

  const admin = createAdminClient()
  const directive = await loadDirective(admin, id)
  if (!directive || directive.user_id !== user.id) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const { action, feedback } = await req.json().catch(() => ({}))

  try {
    if (action === 'approve') {
      if (await getBalance(user.id) <= 0) return NextResponse.json({ error: '點數餘額不足' }, { status: 402 })
      const count = await approveDirective(directive)
      return NextResponse.json({ ok: true, missions: count })
    }
    if (action === 'replan') {
      if (!['plan_ready', 'failed'].includes(directive.status)) {
        return NextResponse.json({ error: '已核准的計畫不能重新規劃，請先取消後重新下達指示' }, { status: 400 })
      }
      if (await getBalance(user.id) <= 0) return NextResponse.json({ error: '點數餘額不足' }, { status: 402 })
      await admin.from('agent_directives').update({ plan_feedback: String(feedback ?? '').trim() || null }).eq('id', id)
      const planned = await generateDirectivePlan(id)
      return NextResponse.json({ ok: true, directive: planned })
    }
    if (action === 'pause') { await pauseDirective(directive); return NextResponse.json({ ok: true }) }
    if (action === 'resume') {
      if (await getBalance(user.id) <= 0) return NextResponse.json({ error: '點數餘額不足' }, { status: 402 })
      await resumeDirective(directive)
      return NextResponse.json({ ok: true })
    }
    if (action === 'cancel') { await cancelDirective(directive); return NextResponse.json({ ok: true }) }
    return NextResponse.json({ error: '不支援的動作' }, { status: 400 })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}
