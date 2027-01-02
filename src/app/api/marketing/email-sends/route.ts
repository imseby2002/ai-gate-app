/**
 * GET /api/marketing/email-sends?days=30
 * 目前使用者的行銷 Email 寄送紀錄與追蹤統計
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const days = Math.min(Math.max(Number(req.nextUrl.searchParams.get('days')) || 30, 1), 365)
  const since = new Date(Date.now() - days * 86400_000).toISOString()
  const { data, error } = await supabase.from('email_sends')
    .select('id, email, name, grp, subject, status, error, open_count, click_count, last_link, delivered_at, opened_at, clicked_at, bounced_at, created_at')
    .eq('user_id', user.id).gte('created_at', since)
    .order('created_at', { ascending: false }).limit(1000)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const rows = data ?? []
  const stats = {
    total: rows.length,
    failed: rows.filter(r => r.status === 'failed').length,
    delivered: rows.filter(r => r.delivered_at || r.opened_at || r.clicked_at).length,
    opened: rows.filter(r => r.opened_at || r.clicked_at).length,
    clicked: rows.filter(r => r.clicked_at).length,
    bounced: rows.filter(r => r.status === 'bounced' || r.status === 'complained').length,
  }
  return NextResponse.json({ items: rows, stats })
}
