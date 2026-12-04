import { NextRequest, NextResponse } from 'next/server'
import { DEFAULT_REMIND_HOURS, runWorkReminders } from '@/lib/shift/work-reminders'
import { availableChannels } from '@/lib/hr/channel-bind'
import { DEFAULT_REPORT_HOUR, runDailyReports } from '@/lib/shift/work-daily-report'
import { getWorkTaskContext } from '../_ctx'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })

// 提醒設定＋公司官方帳號可綁定的通道＋已綁定人數
export async function GET() {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const [{ data: st }, channels, { data: bound }] = await Promise.all([
    ctx.admin.from('work_report_settings').select('remind_enabled, remind_hours, report_enabled, report_hour').eq('owner_id', ctx.ownerId).maybeSingle(),
    availableChannels(ctx.ownerId),
    ctx.admin.from('hr_employee_channels').select('employee_id').eq('owner_id', ctx.ownerId),
  ])
  return NextResponse.json({
    remind_enabled: st?.remind_enabled ?? true,
    remind_hours: st?.remind_hours ?? DEFAULT_REMIND_HOURS,
    report_enabled: st?.report_enabled ?? true,
    report_hour: st?.report_hour ?? DEFAULT_REPORT_HOUR,
    channels: channels.map(c => c.channel),
    bound_employees: new Set((bound ?? []).map(b => b.employee_id)).size,
    can_edit: ctx.full,
  })
}

// 更新設定（人事／管理者）。body: { remind_enabled, remind_hours: number[], report_enabled, report_hour }
export async function PUT(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  if (!ctx.full) return deny(403)
  const b = await req.json().catch(() => ({}))
  const hours = Array.isArray(b.remind_hours)
    ? [...new Set(b.remind_hours.map(Number).filter((h: number) => Number.isInteger(h) && h >= 0 && h <= 23))].sort((a, z) => (a as number) - (z as number)).slice(0, 6)
    : DEFAULT_REMIND_HOURS
  const rh = Number(b.report_hour)
  const { error } = await ctx.admin.from('work_report_settings').upsert({
    owner_id: ctx.ownerId, remind_enabled: b.remind_enabled !== false, remind_hours: hours,
    report_enabled: b.report_enabled !== false, report_hour: Number.isInteger(rh) && rh >= 0 && rh <= 23 ? rh : DEFAULT_REPORT_HOUR,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'owner_id' })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true, remind_hours: hours })
}

// 立即提醒（人事／管理者）：對所有有未完成工作且已綁定的員工推送一次。?report=1＝立即寄送今日完成率報表給主管
export async function POST(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  if (!ctx.full) return deny(403)
  if (req.nextUrl.searchParams.get('report') === '1') {
    const r = await runDailyReports(ctx.admin, { ownerId: ctx.ownerId, force: true })
    return NextResponse.json({ ok: true, reports: r.sent })
  }
  const r = await runWorkReminders(ctx.admin, { ownerId: ctx.ownerId, force: true })
  return NextResponse.json({ ok: true, employees: r.employees, sent: r.sent })
}
