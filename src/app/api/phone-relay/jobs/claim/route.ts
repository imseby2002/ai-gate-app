// POST /api/phone-relay/jobs/claim — 手機領取待發送的工作（一次最多 5 則；卡在發送中超過 10 分鐘的會重新派發）
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requirePhoneDevice, STALE_SENDING_MINUTES } from '@/lib/phone-relay'

export async function POST(req: NextRequest) {
  const auth = await requirePhoneDevice(req)
  if (auth.res) return auth.res
  const { deviceId } = auth.device
  const admin = createAdminClient()
  const stale = new Date(Date.now() - STALE_SENDING_MINUTES * 60_000).toISOString()
  await admin.from('phone_relay_jobs').update({ status: 'queued' })
    .eq('device_id', deviceId).eq('status', 'sending').lt('claimed_at', stale)

  const { data: queued } = await admin.from('phone_relay_jobs').select('id')
    .eq('device_id', deviceId).eq('status', 'queued').order('created_at').limit(5)
  const ids = (queued ?? []).map(j => j.id)
  if (!ids.length) return NextResponse.json({ jobs: [] })
  const { data: jobs } = await admin.from('phone_relay_jobs')
    .update({ status: 'sending', claimed_at: new Date().toISOString() })
    .in('id', ids).eq('status', 'queued')
    .select('id, app, chat_name, text, created_at')
  return NextResponse.json({ jobs: (jobs ?? []).sort((a, b) => a.created_at.localeCompare(b.created_at)) })
}
