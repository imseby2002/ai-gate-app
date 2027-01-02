// GET /api/connector/shopee/conversations — 列出蝦皮連接器已抓到的對話（每個對話最後一則），
// 給 /shopee-connector 頁面顯示用。以一般登入 session 驗證（非裝置 token）。
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const admin = createAdminClient()
  const { data: customers, error } = await admin.from('cs_customers')
    .select('id, from_id, name, platform, last_message_at, message_count')
    .eq('user_id', user.id).eq('industry', 'ecommerce').like('platform', 'shopee%')
    .order('last_message_at', { ascending: false }).limit(100)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!customers?.length) return NextResponse.json({ conversations: [] })

  const ids = customers.map(c => c.from_id)
  const { data: msgs } = await admin.from('cs_messages')
    .select('from_id, message, reply, created_at')
    .eq('user_id', user.id).eq('industry', 'ecommerce').in('from_id', ids)
    .order('created_at', { ascending: false })
  const lastByFrom = new Map<string, { text: string; at: string }>()
  for (const m of msgs || []) {
    if (lastByFrom.has(m.from_id)) continue
    lastByFrom.set(m.from_id, { text: (m.reply || m.message || '').toString(), at: m.created_at })
  }

  const conversations = customers.map(c => ({
    id: c.id, fromId: c.from_id, name: c.name, platform: c.platform,
    lastMessageAt: c.last_message_at, messageCount: c.message_count,
    lastText: lastByFrom.get(c.from_id)?.text || '',
  }))
  return NextResponse.json({ conversations })
}
