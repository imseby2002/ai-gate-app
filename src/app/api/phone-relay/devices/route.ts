/**
 * 手機中繼裝置管理（客服工作台）
 * GET    /api/phone-relay/devices            → { devices, jobs: 最近 30 則發送紀錄 }
 * POST   /api/phone-relay/devices  { name }  → 新增裝置並產生 10 分鐘有效的配對碼（只回傳這一次）
 * DELETE /api/phone-relay/devices  { id }    → 移除裝置（手機 token 立即失效）
 * PATCH  /api/phone-relay/devices  { jobId } → 失敗的發送重新排隊
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getBnbContext } from '@/lib/bnb/context'
import { generatePairCode, PAIR_CODE_TTL_MINUTES, sha256 } from '@/lib/connector/auth'

async function ownerOf() {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase, 'cs')
  return ctx?.ownerId ?? null
}

export async function GET() {
  const ownerId = await ownerOf()
  if (!ownerId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const admin = createAdminClient()
  const [{ data: devices }, { data: jobs }] = await Promise.all([
    admin.from('phone_relay_devices').select('id, name, paired_at, last_seen_at, pair_expires_at, created_at')
      .eq('owner_id', ownerId).is('revoked_at', null).order('created_at'),
    admin.from('phone_relay_jobs').select('id, device_id, chat_name, text, source, status, attempts, error, created_at, sent_at')
      .eq('owner_id', ownerId).order('created_at', { ascending: false }).limit(30),
  ])
  return NextResponse.json({ devices: devices ?? [], jobs: jobs ?? [] })
}

export async function POST(req: NextRequest) {
  const ownerId = await ownerOf()
  if (!ownerId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({}))
  const name = String(body.name ?? '').trim().slice(0, 80) || 'Android 手機'
  const code = generatePairCode()
  const expires = new Date(Date.now() + PAIR_CODE_TTL_MINUTES * 60_000).toISOString()
  const { data, error } = await createAdminClient().from('phone_relay_devices')
    .insert({ owner_id: ownerId, name, pair_code_hash: sha256(code), pair_expires_at: expires })
    .select('id, name').single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ device: data, code, expiresAt: expires })
}

export async function DELETE(req: NextRequest) {
  const ownerId = await ownerOf()
  if (!ownerId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({}))
  const { error } = await createAdminClient().from('phone_relay_devices')
    .update({ revoked_at: new Date().toISOString(), token_hash: null, pair_code_hash: null })
    .eq('id', String(body.id ?? '')).eq('owner_id', ownerId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

export async function PATCH(req: NextRequest) {
  const ownerId = await ownerOf()
  if (!ownerId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({}))
  const { error } = await createAdminClient().from('phone_relay_jobs')
    .update({ status: 'queued', attempts: 0, error: null })
    .eq('id', String(body.jobId ?? '')).eq('owner_id', ownerId).eq('status', 'failed')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
