/**
 * 社群開發每日目標清單（只記錄進度；開啟、加好友、傳訊都由使用者自己按）
 *
 * GET   /api/marketing/leads/outreach?date=YYYY-MM-DD&quota=5
 *   回傳當天清單；不足 quota 時從名單主檔補上還沒開發過、有 LINE／FB／IG 連結的店家（評分高的優先）
 * PATCH /api/marketing/leads/outreach { id, status?, message? }  更新進度
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  OUTREACH_DEFAULT_QUOTA, OUTREACH_QUOTA_OPTIONS, OUTREACH_STATUSES, pickChannel, type OutreachStatus,
} from '@/lib/marketing/outreach-shared'

const ROW_SELECT = 'id, org_id, channel, url, status, picked_on, message, updated_at, org:prospect_orgs(name, address, phone_normalized, raw)'

async function authed() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return user
}

export async function GET(req: NextRequest) {
  const user = await authed()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const sp = req.nextUrl.searchParams
  const date = /^\d{4}-\d{2}-\d{2}$/.test(sp.get('date') ?? '') ? sp.get('date')! : new Date().toISOString().slice(0, 10)
  const quota = (OUTREACH_QUOTA_OPTIONS as readonly number[]).includes(Number(sp.get('quota'))) ? Number(sp.get('quota')) : OUTREACH_DEFAULT_QUOTA
  const admin = createAdminClient()

  const { data: handled, error: hErr } = await admin.from('lead_outreach').select('org_id, status, picked_on').eq('user_id', user.id)
  if (hErr) return NextResponse.json({ error: `讀取清單失敗：${hErr.message}` }, { status: 500 })
  const today = (handled ?? []).filter(r => r.picked_on === date)
  let remainingPool = 0

  {
    const seen = new Set((handled ?? []).map(r => r.org_id))
    const { data: cands, error: cErr } = await admin.from('prospect_orgs')
      .select('id, raw')
      .eq('user_id', user.id)
      .or('raw->>line.not.is.null,raw->>facebook.not.is.null,raw->>instagram.not.is.null')
      .order('last_seen_at', { ascending: false })
      .limit(2000)
    if (cErr) return NextResponse.json({ error: `讀取名單失敗：${cErr.message}` }, { status: 500 })
    const pool = (cands ?? [])
      .filter(o => !seen.has(o.id))
      .map(o => ({ id: o.id, ch: pickChannel(o.raw as Record<string, unknown>), rating: Number((o.raw as { rating?: number })?.rating) || 0 }))
      .filter((o): o is { id: string; ch: NonNullable<ReturnType<typeof pickChannel>>; rating: number } => !!o.ch)
      .sort((a, b) => b.rating - a.rating)
    const take = pool.slice(0, Math.max(0, quota - today.length))
    remainingPool = pool.length - take.length
    if (take.length) {
      const { error } = await admin.from('lead_outreach').upsert(
        take.map(o => ({ user_id: user.id, org_id: o.id, channel: o.ch.channel, url: o.ch.url, picked_on: date })),
        { onConflict: 'user_id,org_id', ignoreDuplicates: true },
      )
      if (error) return NextResponse.json({ error: `建立清單失敗：${error.message}` }, { status: 500 })
    }
  }

  const { data: items, error } = await admin.from('lead_outreach').select(ROW_SELECT)
    .eq('user_id', user.id).eq('picked_on', date).order('created_at')
  if (error) return NextResponse.json({ error: `讀取清單失敗：${error.message}` }, { status: 500 })

  // 累計統計（不含今天新補進來、尚未動作的）
  const all = handled ?? []
  const count = (s: OutreachStatus[]) => all.filter(r => s.includes(r.status as OutreachStatus)).length
  const added = count(['added', 'accepted', 'messaged', 'replied'])
  const accepted = count(['accepted', 'messaged', 'replied'])
  return NextResponse.json({
    date, quota, items: items ?? [], remainingPool,
    stats: { added, accepted, replied: count(['replied']), acceptRate: added ? Math.round((accepted / added) * 100) : 0 },
  })
}

export async function PATCH(req: NextRequest) {
  const user = await authed()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({})) as { id?: string; status?: string; message?: string }
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if (body.status != null) {
    if (!(OUTREACH_STATUSES as readonly string[]).includes(body.status)) return NextResponse.json({ error: '狀態不正確' }, { status: 400 })
    patch.status = body.status
  }
  if (body.message != null) patch.message = String(body.message).slice(0, 2000)
  const { data, error } = await createAdminClient().from('lead_outreach').update(patch)
    .eq('id', body.id ?? '').eq('user_id', user.id).select('id, status, message').maybeSingle()
  if (error) return NextResponse.json({ error: `更新失敗：${error.message}` }, { status: 500 })
  if (!data) return NextResponse.json({ error: '找不到此項目' }, { status: 404 })
  return NextResponse.json({ item: data })
}
