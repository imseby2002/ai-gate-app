/**
 * 只抓名單模式（Google 地圖店家＋官網聯絡方式）
 *
 * POST /api/marketing/leads { keywords, location?, count, language? }
 *   每個關鍵字送一個 Outscraper 非同步查詢，從上次停下的位置接續（skipPlaces），回傳任務 id
 * GET  /api/marketing/leads?id=<jobId>   查詢進度；完成的查詢會寫入名單主檔（去重）並依實際筆數扣點
 * GET  /api/marketing/leads              最近的任務與各關鍵字已抓到的位置
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { precheckUsage } from '@/lib/marketing/billing'
import { LEAD_COUNT_OPTIONS, LEAD_RECORD_COST, splitKeywords } from '@/lib/marketing/leads'
import { createLeadJob, processLeadJob } from '@/lib/marketing/lead-jobs'

export const maxDuration = 120

async function authed() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return { supabase, user }
}

export async function POST(req: NextRequest) {
  const { user } = await authed()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json().catch(() => ({})) as { keywords?: string; location?: string; count?: number; language?: string }
  const kws = splitKeywords(String(body.keywords ?? ''))
  if (kws.length === 0) return NextResponse.json({ error: '請輸入關鍵字' }, { status: 400 })
  const count = (LEAD_COUNT_OPTIONS as readonly number[]).includes(Number(body.count)) ? Number(body.count) : 100
  const location = String(body.location ?? '').trim()

  const blocked = await precheckUsage(user.id, count * kws.length * LEAD_RECORD_COST)
  if (blocked) return NextResponse.json(blocked, { status: 402 })

  const admin = createAdminClient()
  try {
    const job = await createLeadJob(admin, user.id, { keywords: kws, location, count, language: body.language ?? null })
    return NextResponse.json({ job })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}

export async function GET(req: NextRequest) {
  const { supabase, user } = await authed()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const admin = createAdminClient()
  const id = new URL(req.url).searchParams.get('id')

  if (!id) {
    const [{ data: jobs }, { data: cursors }] = await Promise.all([
      admin.from('lead_jobs').select('*').eq('user_id', user.id).order('created_at', { ascending: false }).limit(20),
      admin.from('lead_search_cursors').select('query_key, next_skip, total_found, updated_at').eq('user_id', user.id)
        .order('updated_at', { ascending: false }).limit(50),
    ])
    return NextResponse.json({ jobs: jobs ?? [], cursors: cursors ?? [] })
  }

  const job = await processLeadJob(supabase, admin, user.id, id)
  if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json({ job })
}

