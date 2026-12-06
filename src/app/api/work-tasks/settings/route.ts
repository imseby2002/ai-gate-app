import { NextRequest, NextResponse } from 'next/server'
import { DEFAULT_REMIND_HOURS, runWorkReminders } from '@/lib/shift/work-reminders'
import { availableChannels } from '@/lib/hr/channel-bind'
import { DEFAULT_REPORT_HOUR, runDailyReports } from '@/lib/shift/work-daily-report'
import { DEFAULT_OVERDUE_HOUR, runOverdueAlerts } from '@/lib/shift/work-overdue'
import { DEFAULT_MONTHLY_DAY, DEFAULT_MONTHLY_HOUR, DEFAULT_WEEKLY_HOUR, DEFAULT_WEEKLY_WEEKDAY, runMonthlyReports, runWeeklyReports } from '@/lib/work/weekly-report'
import { getWorkTaskContext } from '../_ctx'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })

// 提醒設定＋公司官方帳號可綁定的通道＋已綁定人數
export async function GET() {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const [{ data: st }, channels, { data: bound }] = await Promise.all([
    ctx.admin.from('work_report_settings').select('remind_enabled, remind_hours, remind_managers, remind_groups, report_enabled, report_hour, overdue_enabled, overdue_hour, weekly_enabled, weekly_weekday, weekly_hour, monthly_enabled, monthly_day, monthly_hour').eq('owner_id', ctx.ownerId).maybeSingle(),
    availableChannels(ctx.ownerId),
    ctx.admin.from('hr_employee_channels').select('employee_id').eq('owner_id', ctx.ownerId),
  ])
  return NextResponse.json({
    remind_enabled: st?.remind_enabled ?? true,
    remind_hours: st?.remind_hours ?? DEFAULT_REMIND_HOURS,
    remind_managers: st?.remind_managers ?? true,
    remind_groups: st?.remind_groups ?? true,
    report_enabled: st?.report_enabled ?? true,
    report_hour: st?.report_hour ?? DEFAULT_REPORT_HOUR,
    overdue_enabled: st?.overdue_enabled ?? true,
    overdue_hour: st?.overdue_hour ?? DEFAULT_OVERDUE_HOUR,
    weekly_enabled: st?.weekly_enabled ?? true,
    weekly_weekday: st?.weekly_weekday ?? DEFAULT_WEEKLY_WEEKDAY,
    weekly_hour: st?.weekly_hour ?? DEFAULT_WEEKLY_HOUR,
    monthly_enabled: st?.monthly_enabled ?? true,
    monthly_day: st?.monthly_day ?? DEFAULT_MONTHLY_DAY,
    monthly_hour: st?.monthly_hour ?? DEFAULT_MONTHLY_HOUR,
    channels: channels.map(c => c.channel),
    bound_employees: new Set((bound ?? []).map(b => b.employee_id)).size,
    can_edit: ctx.full,
  })
}

// 更新設定（人事／管理者）。body: { remind_enabled, remind_hours: number[], report_enabled, report_hour, overdue_enabled, overdue_hour, weekly_enabled, weekly_weekday, weekly_hour, monthly_enabled, monthly_day, monthly_hour }
export async function PUT(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  if (!ctx.full) return deny(403)
  const b = await req.json().catch(() => ({}))
  const hours = Array.isArray(b.remind_hours)
    ? [...new Set(b.remind_hours.map(Number).filter((h: number) => Number.isInteger(h) && h >= 0 && h <= 23))].sort((a, z) => (a as number) - (z as number)).slice(0, 6)
    : DEFAULT_REMIND_HOURS
  const rh = Number(b.report_hour)
  const oh = Number(b.overdue_hour)
  const wd = Number(b.weekly_weekday)
  const wh = Number(b.weekly_hour)
  const md = Number(b.monthly_day)
  const mh = Number(b.monthly_hour)
  const { error } = await ctx.admin.from('work_report_settings').upsert({
    owner_id: ctx.ownerId, remind_enabled: b.remind_enabled !== false, remind_hours: hours,
    remind_managers: b.remind_managers !== false, remind_groups: b.remind_groups !== false,
    report_enabled: b.report_enabled !== false, report_hour: Number.isInteger(rh) && rh >= 0 && rh <= 23 ? rh : DEFAULT_REPORT_HOUR,
    overdue_enabled: b.overdue_enabled !== false, overdue_hour: Number.isInteger(oh) && oh >= 0 && oh <= 23 ? oh : DEFAULT_OVERDUE_HOUR,
    weekly_enabled: b.weekly_enabled !== false, weekly_weekday: Number.isInteger(wd) && wd >= 0 && wd <= 6 ? wd : DEFAULT_WEEKLY_WEEKDAY,
    weekly_hour: Number.isInteger(wh) && wh >= 0 && wh <= 23 ? wh : DEFAULT_WEEKLY_HOUR,
    monthly_enabled: b.monthly_enabled !== false, monthly_day: Number.isInteger(md) && md >= 1 && md <= 28 ? md : DEFAULT_MONTHLY_DAY,
    monthly_hour: Number.isInteger(mh) && mh >= 0 && mh <= 23 ? mh : DEFAULT_MONTHLY_HOUR,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'owner_id' })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true, remind_hours: hours })
}

// 立即提醒（人事／管理者）：對所有有未完成工作且已綁定的員工推送一次。?report=1＝立即寄送今日完成率報表給主管；?overdue=1＝立即通知主管昨天逾期未完成；?weekly=1＝立即寄送目標工作週報；?monthly=1＝立即寄送目標工作月報
export async function POST(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  if (!ctx.full) return deny(403)
  if (req.nextUrl.searchParams.get('report') === '1') {
    const r = await runDailyReports(ctx.admin, { ownerId: ctx.ownerId, force: true })
    return NextResponse.json({ ok: true, reports: r.sent })
  }
  if (req.nextUrl.searchParams.get('monthly') === '1') {
    const r = await runMonthlyReports(ctx.admin, { ownerId: ctx.ownerId, force: true })
    return NextResponse.json({ ok: true, reports: r.sent })
  }
  if (req.nextUrl.searchParams.get('weekly') === '1') {
    const r = await runWeeklyReports(ctx.admin, { ownerId: ctx.ownerId, force: true })
    return NextResponse.json({ ok: true, reports: r.sent })
  }
  if (req.nextUrl.searchParams.get('overdue') === '1') {
    const r = await runOverdueAlerts(ctx.admin, { ownerId: ctx.ownerId, force: true })
    return NextResponse.json({ ok: true, items: r.items, managers: r.managers })
  }
  const r = await runWorkReminders(ctx.admin, { ownerId: ctx.ownerId, force: true })
  return NextResponse.json({ ok: true, employees: r.employees, sent: r.sent })
}
