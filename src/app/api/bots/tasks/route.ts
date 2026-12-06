/**
 * Agent Bot 任務（網頁端）
 * GET  /api/bots/tasks                      → { tasks: 自己最近 50 筆, runners: 公司 Runner 上線狀態 }
 * POST /api/bots/tasks  { engine, prompt }  → 排入佇列，由公司電腦上的 Runner 執行
 */
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { BOT_ENGINES, MAX_PROMPT_CHARS, requireBotsUser, type BotEngine } from '@/lib/bots'

export const dynamic = 'force-dynamic'

export async function GET() {
  const auth = await requireBotsUser()
  if (auth.res) return auth.res
  const { userId, companyId } = auth.user
  const admin = createAdminClient()
  const [{ data: tasks }, { data: runners }] = await Promise.all([
    admin.from('agent_bot_tasks')
      .select('id, engine, prompt, status, result, error, created_at, claimed_at, finished_at')
      .eq('user_id', userId).eq('company_id', companyId)
      .order('created_at', { ascending: false }).limit(50),
    admin.from('agent_bot_runners').select('id, name, engines, paired_at, last_seen_at')
      .eq('company_id', companyId).is('revoked_at', null).not('paired_at', 'is', null),
  ])
  return NextResponse.json({ tasks: tasks ?? [], runners: runners ?? [] })
}

export async function POST(req: NextRequest) {
  const auth = await requireBotsUser()
  if (auth.res) return auth.res
  const { userId, companyId } = auth.user
  const body = await req.json().catch(() => ({}))
  const engine = String(body.engine ?? '') as BotEngine
  const prompt = String(body.prompt ?? '').trim()
  if (!BOT_ENGINES.includes(engine)) return NextResponse.json({ error: '引擎只能選 claude 或 gemini' }, { status: 400 })
  if (!prompt) return NextResponse.json({ error: '請輸入任務內容' }, { status: 400 })
  if (prompt.length > MAX_PROMPT_CHARS) return NextResponse.json({ error: `任務內容上限 ${MAX_PROMPT_CHARS} 字` }, { status: 400 })
  const { data, error } = await createAdminClient().from('agent_bot_tasks')
    .insert({ company_id: companyId, user_id: userId, engine, prompt })
    .select('id, engine, prompt, status, created_at').single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ task: data })
}
