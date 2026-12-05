// 工作回報排程與期間以「公司時區」（人事頁右上角 hr_settings.timezone，預設越南）計算
import type { createAdminClient } from '@/lib/supabase/admin'
import { companyTz, tzParts } from '@/lib/hr/punch'

type Admin = ReturnType<typeof createAdminClient>

export async function ownerClock(admin: Admin, ownerId: string): Promise<{ tz: string; today: string; hour: number }> {
  const tz = await companyTz(admin, ownerId)
  const { date, min } = tzParts(new Date(), tz)
  return { tz, today: date, hour: Math.floor(min / 60) }
}
