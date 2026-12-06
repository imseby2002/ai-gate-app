import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { runWorkReminders } from '@/lib/shift/work-reminders'
import { runDailyReports } from '@/lib/shift/work-daily-report'
import { runOverdueAlerts } from '@/lib/shift/work-overdue'
import { runMonthlyReports, runWeeklyReports } from '@/lib/work/weekly-report'
import { verifyCronAuth } from '@/lib/cron/auth'

// Vercel Cron：每小時整點檢查各公司設定的時段，推送工作回報未完成提醒（員工）、每日完成率報表與逾期未完成通知（主管）
export async function GET(req: Request) {
  const authError = verifyCronAuth(req)
  if (authError) return authError
  const admin = createAdminClient()
  const result = await runWorkReminders(admin)
  const report = await runDailyReports(admin)
  const overdue = await runOverdueAlerts(admin)
  const weekly = await runWeeklyReports(admin)
  const monthly = await runMonthlyReports(admin)
  return NextResponse.json({ ok: true, ...result, reports: report.sent, overdue, weekly: weekly.sent, monthly: monthly.sent })
}
