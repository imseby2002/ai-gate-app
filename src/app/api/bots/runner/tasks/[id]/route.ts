// POST /api/bots/runner/tasks/:id  body: { ok, result?, error? } — Runner 回報執行結果
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { MAX_RESULT_CHARS, requireBotRunner } from '@/lib/bots'

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireBotRunner(req)
  if (auth.res) return auth.res
  const { id } = await params
  const body = await req.json().catch(() => ({}))
  const ok = body.ok === true
  const { data, error } = await createAdminClient().from('agent_bot_tasks')
    .update({
      status: ok ? 'done' : 'failed',
      result: ok ? String(body.result ?? '').slice(0, MAX_RESULT_CHARS) : null,
      error: ok ? null : String(body.error ?? '執行失敗').slice(0, 2000),
      finished_at: new Date().toISOString(),
    })
    .eq('id', id).eq('runner_id', auth.runner.runnerId).eq('status', 'running')
    .select('id').maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: '任務不存在或已被取消／重派' }, { status: 409 })
  return NextResponse.json({ ok: true })
}
