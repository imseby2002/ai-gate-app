// POST /api/bots/runner/pair  body: { code, name?, engines: ['claude','gemini'] } — Runner 用網頁產生的配對碼換取 token（只回傳這一次）
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { generateDeviceToken, normalizePairCode, sha256 } from '@/lib/connector/auth'
import { parseEngines } from '@/lib/bots'

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const code = normalizePairCode(String(body.code ?? ''))
  if (code.length !== 9) return NextResponse.json({ error: '配對碼格式錯誤' }, { status: 400 })
  const engines = parseEngines(body.engines)
  if (!engines.length) return NextResponse.json({ error: '這台電腦沒有可用的 claude 或 gemini CLI' }, { status: 400 })
  const name = String(body.name ?? '').trim().slice(0, 80)
  const token = generateDeviceToken()
  const now = new Date().toISOString()
  const { data: runner } = await createAdminClient().from('agent_bot_runners')
    .update({ token_hash: sha256(token), pair_code_hash: null, pair_expires_at: null, paired_at: now, last_seen_at: now, engines, ...(name ? { name } : {}) })
    .eq('pair_code_hash', sha256(code)).is('paired_at', null).is('revoked_at', null).gt('pair_expires_at', now)
    .select('id, name, engines').maybeSingle()
  if (!runner) return NextResponse.json({ error: '配對碼無效或已過期，請在網頁重新產生' }, { status: 400 })
  return NextResponse.json({ ok: true, token, runner })
}
