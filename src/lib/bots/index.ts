// Agent Bot：員工在網頁送任務 → 公司自己電腦上的 Runner（worker/agent-bot-runner.mjs）用已登入的 claude／gemini CLI 執行 → 回報結果。
// 走的是該電腦登入帳號的月租額度，不走 API Key。只有 companies.enabled_modules 含 'bots' 的公司可用（總管理員也不例外）。
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getUserCompany, type CompanyRole } from '@/lib/company/membership'
import { sha256 } from '@/lib/connector/auth'

export const BOTS_MODULE_ID = 'bots'
export const BOT_ENGINES = ['claude', 'gemini'] as const
export type BotEngine = typeof BOT_ENGINES[number]
export const MAX_PROMPT_CHARS = 20_000
export const MAX_RESULT_CHARS = 200_000
export const STALE_RUNNING_MINUTES = 30
export const MAX_TASK_ATTEMPTS = 2

export interface BotsUser { userId: string; companyId: string; role: CompanyRole }

type Fail = { res: NextResponse; user?: never }
type Ok = { user: BotsUser; res?: never }

/** 網頁端：登入、帳號未停用、所屬公司有勾選 bots 模組 */
export async function requireBotsUser(): Promise<Ok | Fail> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { res: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const admin = createAdminClient()
  const { data: profile } = await admin.from('profiles').select('is_active').eq('id', user.id).maybeSingle()
  if (!profile?.is_active) return { res: NextResponse.json({ error: '帳號已停用' }, { status: 403 }) }
  const company = await getUserCompany(user.id)
  if (!company) return { res: NextResponse.json({ error: '需屬於公司才能使用 Agent Bot' }, { status: 403 }) }
  const { data: c, error } = await admin.from('companies').select('enabled_modules').eq('id', company.companyId).maybeSingle()
  if (error) console.error('[bots] companies 查詢失敗', { companyId: company.companyId, error })
  if (!(c?.enabled_modules ?? []).includes(BOTS_MODULE_ID)) {
    return { res: NextResponse.json({ error: '公司未開通 Agent Bot' }, { status: 403 }) }
  }
  return { user: { userId: user.id, companyId: company.companyId, role: company.role } }
}

export function canManageRunners(role: CompanyRole) {
  return role === 'owner' || role === 'admin'
}

export interface BotRunner { runnerId: string; companyId: string; engines: string[] }

/** Runner 端：Bearer token，順便更新最後上線時間；公司取消勾選 bots 後立即失效 */
export async function requireBotRunner(req: NextRequest): Promise<{ runner: BotRunner; res?: never } | { runner?: never; res: NextResponse }> {
  const header = req.headers.get('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) return { res: NextResponse.json({ error: '缺少 Runner token' }, { status: 401 }) }
  const admin = createAdminClient()
  const { data: r } = await admin.from('agent_bot_runners')
    .select('id, company_id, engines, revoked_at').eq('token_hash', sha256(token)).maybeSingle()
  if (!r || r.revoked_at) return { res: NextResponse.json({ error: 'Runner 未配對或已移除，請重新配對' }, { status: 401 }) }
  const { data: c } = await admin.from('companies').select('enabled_modules').eq('id', r.company_id).maybeSingle()
  if (!(c?.enabled_modules ?? []).includes(BOTS_MODULE_ID)) {
    return { res: NextResponse.json({ error: '公司未開通 Agent Bot' }, { status: 403 }) }
  }
  await admin.from('agent_bot_runners').update({ last_seen_at: new Date().toISOString() }).eq('id', r.id)
  return { runner: { runnerId: r.id, companyId: r.company_id, engines: r.engines ?? [] } }
}

export function parseEngines(input: unknown): BotEngine[] {
  const list = Array.isArray(input) ? input : []
  return BOT_ENGINES.filter(e => list.includes(e))
}
