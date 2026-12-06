// POST /api/bots/runner/claim  body: { engines? } — Runner 領取一筆任務（只領自己裝了的引擎；執行中超過 30 分鐘的會重派或判定失敗）
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { MAX_TASK_ATTEMPTS, parseEngines, requireBotRunner, STALE_RUNNING_MINUTES } from '@/lib/bots'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  const auth = await requireBotRunner(req)
  if (auth.res) return auth.res
  const { runnerId, companyId } = auth.runner
  const body = await req.json().catch(() => ({}))
  const reported = parseEngines(body.engines)
  const engines = reported.length ? reported : parseEngines(auth.runner.engines)
  if (!engines.length) return NextResponse.json({ task: null })
  const admin = createAdminClient()
  if (reported.length) await admin.from('agent_bot_runners').update({ engines: reported }).eq('id', runnerId)

  const stale = new Date(Date.now() - STALE_RUNNING_MINUTES * 60_000).toISOString()
  const { data: stuck } = await admin.from('agent_bot_tasks').select('id, attempts')
    .eq('company_id', companyId).eq('status', 'running').lt('claimed_at', stale)
  for (const t of stuck ?? []) {
    const giveUp = (t.attempts ?? 0) >= MAX_TASK_ATTEMPTS
    await admin.from('agent_bot_tasks')
      .update(giveUp
        ? { status: 'failed', error: '執行逾時', finished_at: new Date().toISOString() }
        : { status: 'queued', runner_id: null })
      .eq('id', t.id).eq('status', 'running')
  }

  const { data: next } = await admin.from('agent_bot_tasks').select('id, attempts')
    .eq('company_id', companyId).eq('status', 'queued').in('engine', engines)
    .order('created_at').limit(1).maybeSingle()
  if (!next) return NextResponse.json({ task: null })
  const { data: task } = await admin.from('agent_bot_tasks')
    .update({ status: 'running', runner_id: runnerId, claimed_at: new Date().toISOString(), attempts: (next.attempts ?? 0) + 1 })
    .eq('id', next.id).eq('status', 'queued')
    .select('id, engine, prompt').maybeSingle()
  return NextResponse.json({ task: task ?? null })
}
