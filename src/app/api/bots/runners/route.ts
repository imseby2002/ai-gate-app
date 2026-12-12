/**
 * Agent Bot Runner 管理（公司負責人／管理員）
 * GET    /api/bots/runners            → { runners, canManage }
 * POST   /api/bots/runners  { name }  → 新增 Runner 並產生 10 分鐘有效的配對碼（只回傳這一次）
 * DELETE /api/bots/runners  { id }    → 移除 Runner（token 立即失效）
 */
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { generatePairCode, PAIR_CODE_TTL_MINUTES, sha256 } from '@/lib/connector/auth'
import { canManageRunners, requireBotsUser } from '@/lib/bots'

export const dynamic = 'force-dynamic'

export async function GET() {
  const auth = await requireBotsUser()
  if (auth.res) return auth.res
  const { data } = await createAdminClient().from('agent_bot_runners')
    .select('id, name, engines, paired_at, last_seen_at, pair_expires_at, created_at')
    .eq('company_id', auth.user.companyId).is('revoked_at', null).order('created_at')
  return NextResponse.json({ runners: data ?? [], canManage: canManageRunners(auth.user.role) })
}

export async function POST(req: NextRequest) {
  const auth = await requireBotsUser()
  if (auth.res) return auth.res
  if (!canManageRunners(auth.user.role)) return NextResponse.json({ error: '只有公司負責人或管理員可新增 Runner' }, { status: 403 })
  const body = await req.json().catch(() => ({}))
  const name = String(body.name ?? '').trim().slice(0, 80) || '公司電腦'
  const code = generatePairCode()
  const expires = new Date(Date.now() + PAIR_CODE_TTL_MINUTES * 60_000).toISOString()
  const { data, error } = await createAdminClient().from('agent_bot_runners')
    .insert({ company_id: auth.user.companyId, created_by: auth.user.userId, name, pair_code_hash: sha256(code), pair_expires_at: expires })
    .select('id, name').single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ runner: data, code, expiresAt: expires })
}

export async function DELETE(req: NextRequest) {
  const auth = await requireBotsUser()
  if (auth.res) return auth.res
  if (!canManageRunners(auth.user.role)) return NextResponse.json({ error: '只有公司負責人或管理員可移除 Runner' }, { status: 403 })
  const body = await req.json().catch(() => ({}))
  const { error } = await createAdminClient().from('agent_bot_runners')
    .update({ revoked_at: new Date().toISOString(), token_hash: null, pair_code_hash: null })
    .eq('id', String(body.id ?? '')).eq('company_id', auth.user.companyId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
