/**
 * GET /api/cron/storage-offload（Vercel Cron，每分鐘）
 * 把剛上傳到 Supabase 的檔案盡快搬到系統 Google Drive，Supabase 只留縮圖。
 * 細節見 src/lib/backup/storage-offload.ts
 */
import { NextResponse } from 'next/server'
import { runStorageOffload } from '@/lib/backup/storage-offload'
import { verifyCronAuth } from '@/lib/cron/auth'

export const maxDuration = 60

export async function GET(req: Request) {
  const authError = verifyCronAuth(req)
  if (authError) return authError

  const result = await runStorageOffload({ budgetMs: 55_000 })
  return NextResponse.json(result, { status: result.ok ? 200 : 500 })
}
