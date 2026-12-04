/**
 * GET /api/cron/storage-archive（Vercel Cron，每日）
 * 把沒被引用且超過 30 天的素材搬到 Google Drive 歸檔，細節見 src/lib/backup/storage-archive.ts
 */
import { NextResponse } from 'next/server'
import { runStorageArchive } from '@/lib/backup/storage-archive'
import { verifyCronAuth } from '@/lib/cron/auth'

export const maxDuration = 300

export async function GET(req: Request) {
  const authError = verifyCronAuth(req)
  if (authError) return authError

  const result = await runStorageArchive({ minAgeDays: 30 })
  return NextResponse.json(result, { status: result.ok ? 200 : 500 })
}
