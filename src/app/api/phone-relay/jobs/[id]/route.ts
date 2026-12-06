// POST /api/phone-relay/jobs/[id]  body: { ok: boolean, error? } — 手機回報發送結果；失敗未滿 3 次會重新排隊
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { MAX_JOB_ATTEMPTS, requirePhoneDevice } from '@/lib/phone-relay'

type Ctx = { params: Promise<{ id: string }> }

export async function POST(req: NextRequest, { params }: Ctx) {
  const auth = await requirePhoneDevice(req)
  if (auth.res) return auth.res
  const { id } = await params
  const body = await req.json().catch(() => ({}))
  const admin = createAdminClient()
  const { data: job } = await admin.from('phone_relay_jobs').select('id, attempts')
    .eq('id', id).eq('device_id', auth.device.deviceId).maybeSingle()
  if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const attempts = (job.attempts ?? 0) + 1
  const patch = body.ok
    ? { status: 'sent', attempts, sent_at: new Date().toISOString(), error: null }
    : { status: attempts >= MAX_JOB_ATTEMPTS ? 'failed' : 'queued', attempts, error: String(body.error ?? '發送失敗').slice(0, 500) }
  const { error } = await admin.from('phone_relay_jobs').update(patch).eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true, status: patch.status })
}
