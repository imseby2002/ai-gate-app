/**
 * POST /api/marketing/email-webhook
 * Resend webhook：回寫行銷 Email 的送達／開信／點擊／退信狀態到 email_sends
 * 需設定環境變數 RESEND_WEBHOOK_SECRET（Resend 後台 Webhooks 頁面的 Signing secret）
 */
import { NextRequest, NextResponse } from 'next/server'
import { Resend } from 'resend'
import { createAdminClient } from '@/lib/supabase/admin'

export const runtime = 'nodejs'

type EmailEvent = {
  type: string
  created_at?: string
  data?: { email_id?: string; click?: { link?: string } }
}

// 狀態只往「更進一步」更新，避免晚到的 delivered 蓋掉 opened
const RANK: Record<string, number> = { sent: 0, delayed: 1, delivered: 2, opened: 3, clicked: 4, failed: 5, suppressed: 5, bounced: 6, complained: 7 }

export async function POST(req: NextRequest) {
  const secret = process.env.RESEND_WEBHOOK_SECRET
  if (!secret) return NextResponse.json({ error: 'RESEND_WEBHOOK_SECRET 未設定' }, { status: 500 })

  const payload = await req.text()
  let event: EmailEvent
  try {
    event = new Resend(process.env.RESEND_API_KEY).webhooks.verify({
      payload,
      headers: {
        id: req.headers.get('svix-id') ?? '',
        timestamp: req.headers.get('svix-timestamp') ?? '',
        signature: req.headers.get('svix-signature') ?? '',
      },
      webhookSecret: secret,
    }) as unknown as EmailEvent
  } catch {
    return NextResponse.json({ error: 'invalid signature' }, { status: 400 })
  }

  const id = event.data?.email_id
  const status = event.type?.startsWith('email.') ? event.type.slice(6).replace('delivery_delayed', 'delayed') : ''
  if (!id || !(status in RANK)) return NextResponse.json({ ok: true, ignored: true })

  const admin = createAdminClient()
  const { data: row } = await admin.from('email_sends')
    .select('id, status, open_count, click_count, opened_at, clicked_at, delivered_at, bounced_at')
    .eq('resend_id', id).maybeSingle()
  if (!row) return NextResponse.json({ ok: true, ignored: true })

  const at = event.created_at ?? new Date().toISOString()
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if ((RANK[status] ?? 0) > (RANK[row.status] ?? 0)) patch.status = status
  if (status === 'delivered' && !row.delivered_at) patch.delivered_at = at
  if (status === 'opened') { patch.open_count = (row.open_count ?? 0) + 1; if (!row.opened_at) patch.opened_at = at }
  if (status === 'clicked') {
    patch.click_count = (row.click_count ?? 0) + 1
    if (!row.clicked_at) patch.clicked_at = at
    if (event.data?.click?.link) patch.last_link = event.data.click.link.slice(0, 500)
  }
  if ((status === 'bounced' || status === 'complained') && !row.bounced_at) patch.bounced_at = at

  await admin.from('email_sends').update(patch).eq('id', row.id)
  return NextResponse.json({ ok: true })
}
