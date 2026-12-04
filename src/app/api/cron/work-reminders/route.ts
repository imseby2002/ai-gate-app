import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { runWorkReminders } from '@/lib/shift/work-reminders'
import { verifyCronAuth } from '@/lib/cron/auth'

// Vercel Cron：每小時整點檢查各公司設定的提醒時段，推送工作回報未完成提醒
export async function GET(req: Request) {
  const authError = verifyCronAuth(req)
  if (authError) return authError
  const result = await runWorkReminders(createAdminClient())
  return NextResponse.json({ ok: true, ...result })
}
