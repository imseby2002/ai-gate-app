/**
 * GET /api/me/employee-portal — 登入帳號綁定的員工專區入口
 * 一人可同時是多家公司的員工：url＝目前所在公司（公司子網域，或右上角切換的公司）的員工專區；
 * portals＝所有可進入的公司員工專區（可切換）。目前公司沒有綁定時，只有一家可進就用那家。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { companyFromHost } from '@/lib/company/fromHost'
import { resolveActiveCompanyId } from '@/lib/company/activeCompany'
import { isSuperAdminUser } from '@/lib/auth/admin-check'

export const dynamic = 'force-dynamic'

interface Portal { company_id: string; name: string; url: string; current: boolean }

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ url: null, portals: [] }, { status: 401 })
  const admin = createAdminClient()

  // 目前公司：公司子網域優先，其次右上角切換的公司／預設公司
  const fromHost = await companyFromHost(req.headers.get('host') ?? '')
  let currentId = fromHost?.companyId ?? null
  if (!currentId) {
    const { data: profile } = await admin.from('profiles').select('user_type, company_id').eq('id', user.id).maybeSingle()
    currentId = await resolveActiveCompanyId(admin, user.id, isSuperAdminUser(user, profile), profile?.company_id ?? null)
  }

  // 本人綁定的在職員工資料（有打卡編號才進得了員工專區）→ 所屬公司（資料 owner 的公司）
  const { data: emps } = await admin.from('hr_employees').select('owner_id, attendance_no')
    .eq('profile_id', user.id).eq('status', 'active')
  const owners = [...new Set((emps ?? []).filter(e => String(e.attendance_no ?? '').trim()).map(e => e.owner_id as string))]
  const { data: ownerRows } = owners.length
    ? await admin.from('profiles').select('id, company_id').in('id', owners)
    : { data: [] }
  const companyIds = [...new Set((ownerRows ?? []).map(o => o.company_id as string | null).filter((x): x is string => !!x))]
  const { data: companies } = companyIds.length
    ? await admin.from('companies').select('id, name, slug').in('id', companyIds)
    : { data: [] }

  const portals: Portal[] = (companies ?? []).filter(c => c.slug).map(c => ({
    company_id: c.id as string, name: String(c.name ?? ''), url: `https://${c.slug}.im-tourist.com/api/e/sso`, current: c.id === currentId,
  })).sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name))

  const current = portals.find(p => p.current) ?? (portals.length === 1 ? portals[0] : null)
  return NextResponse.json({ url: current?.url ?? null, portals })
}
