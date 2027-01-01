import { NextRequest, NextResponse } from 'next/server'
import { getUnitContext } from '@/lib/auth/unit-access'
import { marketingCompany } from '@/lib/marketing/company'
import { buildProgressReport, isLogManager, type LogScope, type ProgressLang } from '@/lib/logs/progress'
import type { createAdminClient } from '@/lib/supabase/admin'

export const maxDuration = 180

type Admin = ReturnType<typeof createAdminClient>
const DATE = /^\d{4}-\d{2}-\d{2}$/

async function access(scope: LogScope): Promise<{ admin: Admin; ownerId: string; userId: string } | { status: number }> {
  if (scope === 'rd') {
    const ctx = await getUnitContext('rd')
    if (!ctx.ok) return { status: ctx.status }
    return { admin: ctx.admin, ownerId: ctx.ownerId, userId: ctx.userId }
  }
  const c = await marketingCompany()
  if (!c) return { status: 403 }
  return { admin: c.admin, ownerId: c.ownerId, userId: c.userId }
}
const scopeOf = (v: unknown): LogScope | '' => (v === 'rd' ? 'rd' : v === 'marketing' ? 'marketing' : '')
const deny = (status: number) => NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status })

// GET /api/logs/progress?scope=rd            → { canView, reports: [...] }（歷次報告清單）
// GET /api/logs/progress?scope=rd&id=<uuid>  → { report }
export async function GET(req: NextRequest) {
  const sp = new URL(req.url).searchParams
  const scope = scopeOf(sp.get('scope'))
  if (!scope) return NextResponse.json({ error: 'scope required' }, { status: 400 })
  const a = await access(scope)
  if ('status' in a) return deny(a.status)
  if (!(await isLogManager(a.admin, a.userId))) return NextResponse.json({ canView: false, reports: [] })

  const id = sp.get('id')
  if (id) {
    const { data } = await a.admin.from('log_progress_reports')
      .select('id, period_from, period_to, lang, result, created_by_name, created_at')
      .eq('id', id).eq('owner_id', a.ownerId).eq('scope', scope).maybeSingle()
    if (!data) return NextResponse.json({ error: 'not found' }, { status: 404 })
    return NextResponse.json({ report: data })
  }
  const { data } = await a.admin.from('log_progress_reports')
    .select('id, period_from, period_to, lang, created_by_name, created_at')
    .eq('owner_id', a.ownerId).eq('scope', scope).order('created_at', { ascending: false }).limit(30)
  return NextResponse.json({ canView: true, reports: data ?? [] })
}

// POST /api/logs/progress { scope, from, to, lang } → 產生並儲存報告
export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => ({}))
  const scope = scopeOf(b?.scope)
  const from = String(b?.from ?? ''), to = String(b?.to ?? '')
  const lang: ProgressLang = b?.lang === 'vi' ? 'vi' : b?.lang === 'en' ? 'en' : 'zh-TW'
  if (!scope || !DATE.test(from) || !DATE.test(to) || from > to) return NextResponse.json({ error: 'scope / from / to 不正確' }, { status: 400 })
  if ((Date.parse(to) - Date.parse(from)) / 86400_000 > 366) return NextResponse.json({ error: '期間最多一年' }, { status: 400 })

  const a = await access(scope)
  if ('status' in a) return deny(a.status)
  if (!(await isLogManager(a.admin, a.userId))) return deny(403)

  try {
    const result = await buildProgressReport(a.admin, a.ownerId, scope, from, to, lang)
    if (!result.employees.length) return NextResponse.json({ error: '這段期間沒有員工日誌' }, { status: 404 })
    const { data: prof } = await a.admin.from('profiles').select('full_name, email').eq('id', a.userId).maybeSingle()
    const by = String(prof?.full_name || prof?.email || '').trim() || null
    const { data, error } = await a.admin.from('log_progress_reports').insert({
      owner_id: a.ownerId, scope, period_from: from, period_to: to, lang, result, created_by: a.userId, created_by_name: by,
    }).select('id, period_from, period_to, lang, result, created_by_name, created_at').single()
    if (error) throw new Error(error.message)
    return NextResponse.json({ report: data })
  } catch (e) {
    console.error('[logs/progress] failed:', e)
    return NextResponse.json({ error: 'AI 分析失敗，請稍後再試' }, { status: 500 })
  }
}
