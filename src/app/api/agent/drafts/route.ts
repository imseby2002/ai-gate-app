import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hasModuleAccess } from '@/lib/module-access'
import { getBalance, deductCredits } from '@/lib/skills/billing'
import { resolveMissionOwner } from '@/lib/agents/missions'
import { generateContentDrafts, DRAFT_CHANNELS, DRAFT_REVIEW_NOTE } from '@/lib/agents/drafts'

export const maxDuration = 200

async function auth() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  if (!await hasModuleAccess(supabase, user.id, 'agent')) {
    return { error: NextResponse.json({ error: '尚未開通 Agent 模組' }, { status: 403 }) }
  }
  const admin = createAdminClient()
  return { user, admin, ownerId: await resolveMissionOwner(admin, user.id) }
}

// 目前公司的品牌名稱與最近的草稿
export async function GET() {
  const a = await auth()
  if ('error' in a) return a.error
  const [{ data: brand }, { data: items, error }] = await Promise.all([
    a.admin.from('mkt_brand').select('name').eq('owner_id', a.ownerId).maybeSingle(),
    a.admin.from('mkt_content')
      .select('id, topic, channels, outputs, status, created_at')
      .eq('owner_id', a.ownerId)
      .eq('review_note', DRAFT_REVIEW_NOTE)
      .order('created_at', { ascending: false })
      .limit(30),
  ])
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ brandName: (brand?.name as string | undefined) ?? null, items: items ?? [] })
}

// 產生草稿：{ request, channels[] } → 一次產出、存入行銷中心內容庫（待審核）
export async function POST(req: NextRequest) {
  const a = await auth()
  if ('error' in a) return a.error
  const b = await req.json().catch(() => ({}))
  const request = String(b.request ?? '').trim().slice(0, 2000)
  const channels = (Array.isArray(b.channels) ? b.channels.map(String) : [])
    .filter((c: string) => (DRAFT_CHANNELS as readonly string[]).includes(c))
  if (!request) return NextResponse.json({ error: '請填寫需求' }, { status: 400 })
  if (await getBalance(a.user.id) <= 0) return NextResponse.json({ error: '點數餘額不足' }, { status: 402 })

  try {
    const { items, model, costUsd } = await generateContentDrafts(a.admin, a.ownerId, request, channels)
    if (costUsd > 0) await deductCredits(a.user.id, costUsd, 'agent-content-draft')
    const { data, error } = await a.admin.from('mkt_content').insert(items.map(it => ({
      owner_id: a.ownerId,
      topic: it.topic,
      brief: request,
      channels,
      outputs: it.outputs,
      status: 'review',
      model,
      review_note: DRAFT_REVIEW_NOTE,
    }))).select('id, topic, channels, outputs, status, created_at')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ items: data ?? [] })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
