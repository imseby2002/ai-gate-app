import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMeetingActor } from '@/lib/meeting/access'
import { newShareToken, hashShareToken, loadSummary } from '@/lib/meeting/summary-share'

const LANGS = ['zh-TW', 'vi', 'en'] as const

// 只有主持人或系統管理者可以建立／停用分享連結
async function canShare(req: NextRequest, meetingId: string) {
  const actor = await resolveMeetingActor(req, meetingId)
  if (!actor || actor.kind !== 'user') return null
  if (actor.isHost) return actor
  const { data: p } = await createAdminClient().from('profiles').select('user_type').eq('id', actor.id).maybeSingle()
  return p?.user_type === 'admin' ? actor : null
}

// GET ?meetingId=  分享連結清單
export async function GET(req: NextRequest) {
  const meetingId = new URL(req.url).searchParams.get('meetingId') ?? ''
  const actor = await canShare(req, meetingId)
  if (!actor) return NextResponse.json({ canShare: false, shares: [] })
  const { data } = await createAdminClient().from('meeting_summary_shares')
    .select('id, lang, created_at, expires_at, revoked_at, views, last_viewed_at').eq('meeting_id', meetingId).order('created_at', { ascending: false })
  return NextResponse.json({ canShare: true, shares: data ?? [] })
}

// POST { meetingId, lang, days }  建立分享連結（連結只回傳這一次）
export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => ({}))
  const meetingId = String(b?.meetingId ?? '')
  const lang = LANGS.includes(b?.lang) ? b.lang as (typeof LANGS)[number] : 'zh-TW'
  const days = [1, 7, 30, 0].includes(Number(b?.days)) ? Number(b.days) : 7
  const actor = await canShare(req, meetingId)
  if (!actor) return NextResponse.json({ error: '只有主持人或管理者可以分享' }, { status: 403 })
  const admin = createAdminClient()
  const s = await loadSummary(admin, meetingId, lang)
  if (!s?.summary) return NextResponse.json({ error: '這個語言還沒有 AI 整理，請先整理' }, { status: 400 })
  const token = newShareToken()
  const { error } = await admin.from('meeting_summary_shares').insert({
    meeting_id: meetingId, lang, token_hash: hashShareToken(token), created_by: actor.id,
    expires_at: days ? new Date(Date.now() + days * 86400_000).toISOString() : null,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ url: `${new URL(req.url).origin}/ms/${token}` })
}

// DELETE { meetingId, id }  停用分享連結
export async function DELETE(req: NextRequest) {
  const b = await req.json().catch(() => ({}))
  const meetingId = String(b?.meetingId ?? '')
  const actor = await canShare(req, meetingId)
  if (!actor) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  await createAdminClient().from('meeting_summary_shares').update({ revoked_at: new Date().toISOString() })
    .eq('id', String(b?.id ?? '')).eq('meeting_id', meetingId).is('revoked_at', null)
  return NextResponse.json({ ok: true })
}
