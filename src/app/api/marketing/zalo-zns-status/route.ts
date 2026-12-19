/**
 * GET /api/marketing/zalo-zns-status
 * 潛在客戶行銷 Zalo ZNS 頻道是否已設定（Access Token + 範本 ID），供前端顯示設定狀態。
 */
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getBnbContext } from '@/lib/bnb/context'
import { getZaloZnsConfig } from '@/lib/telephony/zalo-zns'

export const dynamic = 'force-dynamic'

export async function GET() {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase, 'cs')
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const zns = await getZaloZnsConfig(ctx.ownerId)
  return NextResponse.json({
    configured: !!(zns.accessToken && zns.templateId),
    templateId: zns.templateId ?? null,
  })
}
