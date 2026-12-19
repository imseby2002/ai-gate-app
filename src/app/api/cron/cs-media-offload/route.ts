/**
 * GET /api/cron/cs-media-offload（Vercel Cron，每日）
 * 把客服圖片 bucket cs-media 中超過 30 天的圖片登記為待卸載，
 * 由每分鐘的 storage-offload cron 搬到 Google Drive、Supabase 只留縮圖。
 * 觀看走 /api/marketing/cs-media 代理串流。
 */
import { NextResponse } from 'next/server'
import { registerAgedOffload } from '@/lib/backup/storage-offload'
import { verifyCronAuth } from '@/lib/cron/auth'

export const maxDuration = 60

const CS_MEDIA_RETENTION_DAYS = 30

export async function GET(req: Request) {
  const authError = verifyCronAuth(req)
  if (authError) return authError

  const result = await registerAgedOffload({ bucket: 'cs-media', minAgeDays: CS_MEDIA_RETENTION_DAYS, limit: 500 })
  return NextResponse.json(result, { status: result.error ? 500 : 200 })
}
