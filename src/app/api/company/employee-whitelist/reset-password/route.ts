import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getUserCompany } from '@/lib/company/membership'
import { getInitialPassword } from '@/lib/company/employee-provision'

// 將本公司「已註冊」員工的登入密碼重設為公司初始密碼（例如離職換人接手帳號）。
// body: { email }
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const company = await getUserCompany(user.id)
  if (!company) return NextResponse.json({ error: '尚未屬於任何公司' }, { status: 400 })
  if (company.role !== 'owner' && company.role !== 'admin') return NextResponse.json({ error: '僅公司負責人或管理員可重設密碼' }, { status: 403 })

  const admin = createAdminClient()
  const b = await req.json().catch(() => ({}))
  const email = String(b.email ?? '').toLowerCase().trim()
  if (!email) return NextResponse.json({ error: 'Email is required' }, { status: 400 })

  const initialPassword = await getInitialPassword(admin, company.companyId)
  if (!initialPassword) return NextResponse.json({ error: 'no_initial_password' }, { status: 400 })

  const { data: target } = await admin.from('profiles').select('id').eq('email', email).eq('company_id', company.companyId).maybeSingle()
  if (!target) return NextResponse.json({ error: '此 Email 不是本公司已註冊的員工' }, { status: 404 })

  const { error } = await admin.auth.admin.updateUserById(target.id, { password: initialPassword })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
