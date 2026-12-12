/**
 * 潛在客戶名單主檔（持久化 + 去重）
 *
 * GET    /api/marketing/prospect-orgs            讀回我累積的名單
 * POST   /api/marketing/prospect-orgs            批次 upsert（去重合併），回傳合併後名單
 * PATCH  /api/marketing/prospect-orgs            更新單筆（selected / call_status）
 * DELETE /api/marketing/prospect-orgs            清空我的名單
 *
 * 去重鍵 dedup_key：有正規化電話用電話；否則用 名稱+地址 正規化。
 * 重複者更新 last_seen_at、search_count+1，保留既有 selected/call_status；新者插入。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { upsertProspectOrgs, type IncomingOrg } from '@/lib/marketing/prospect-store'

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data, error } = await supabase
    .from('prospect_orgs')
    .select('*')
    .eq('user_id', user.id)
    .order('last_seen_at', { ascending: false })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ orgs: data ?? [] })
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json().catch(() => null)
  const incoming: IncomingOrg[] = Array.isArray(body?.orgs) ? body.orgs : []
  if (incoming.length === 0) return NextResponse.json({ orgs: [], added: 0, duplicated: 0 })

  const { added, duplicated } = await upsertProspectOrgs(supabase, user.id, incoming)

  // 回傳合併後完整名單
  const { data: merged } = await supabase
    .from('prospect_orgs')
    .select('*')
    .eq('user_id', user.id)
    .order('last_seen_at', { ascending: false })

  return NextResponse.json({ orgs: merged ?? [], added, duplicated })
}

export async function PATCH(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id, selected, call_status } = await req.json().catch(() => ({}))
  if (!id) return NextResponse.json({ error: 'id_required' }, { status: 400 })

  const patch: Record<string, unknown> = {}
  if (typeof selected === 'boolean') patch.selected = selected
  if (typeof call_status === 'string') {
    patch.call_status = call_status
    if (call_status === 'called') patch.called_at = new Date().toISOString()
  }
  if (Object.keys(patch).length === 0) return NextResponse.json({ ok: true })

  const { error } = await supabase
    .from('prospect_orgs')
    .update(patch)
    .eq('id', id)
    .eq('user_id', user.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

// DELETE ?id=<uuid> 刪單筆；無 id 清空全部
export async function DELETE(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const id = new URL(req.url).searchParams.get('id')
  let q = supabase.from('prospect_orgs').delete().eq('user_id', user.id)
  if (id) q = q.eq('id', id)

  const { error } = await q
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
