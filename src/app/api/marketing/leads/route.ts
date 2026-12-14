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
import { chargeUsage, precheckUsage } from '@/lib/marketing/billing'
import { upsertProspectOrgs, type IncomingOrg } from '@/lib/marketing/prospect-store'
import {
  LEAD_COUNT_OPTIONS, LEAD_RECORD_COST, MAX_PLACES_PER_QUERY,
  fetchLeadResults, outscraperLanguage, placeToLead, queryKey, splitKeywords, submitLeadSearch,
} from '@/lib/marketing/leads'

export const maxDuration = 120

type LeadRequest = {
  queryKey: string; query: string; skip: number; limit: number
  requestId?: string; resultsUrl?: string
  state: 'pending' | 'done' | 'failed' | 'exhausted'
  found?: number; added?: number; error?: string
}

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
  const requests: LeadRequest[] = []
  for (const kw of kws) {
    const query = `${kw} ${location}`.trim()
    const qk = queryKey(query)
    const { data: cursor } = await admin.from('lead_search_cursors').select('next_skip')
      .eq('user_id', user.id).eq('query_key', qk).maybeSingle()
    const skip = cursor?.next_skip ?? 0
    const limit = Math.min(count, MAX_PLACES_PER_QUERY - skip)
    if (limit <= 0) {
      requests.push({ queryKey: qk, query, skip, limit: 0, state: 'exhausted' })
      continue
    }
    try {
      const r = await submitLeadSearch(query, limit, skip, outscraperLanguage(body.language))
      requests.push({ queryKey: qk, query, skip, limit, ...r, state: 'pending' })
    } catch (e) {
      requests.push({ queryKey: qk, query, skip, limit, state: 'failed', error: e instanceof Error ? e.message : String(e) })
    }
  }

  const allDone = requests.every(r => r.state !== 'pending')
  const { data: job, error } = await admin.from('lead_jobs').insert({
    user_id: user.id,
    status: allDone ? 'done' : 'running',
    params: { keywords: kws, location, count, language: body.language ?? null },
    requests,
  }).select('*').single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ job })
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

  const { data: job } = await admin.from('lead_jobs').select('*').eq('id', id).eq('user_id', user.id).maybeSingle()
  if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (job.status !== 'running') return NextResponse.json({ job })

  // 搶處理權，避免同時兩次輪詢重複寫入與扣點
  const { data: claimed } = await admin.from('lead_jobs')
    .update({ status: 'processing', updated_at: new Date().toISOString() })
    .eq('id', id).eq('status', 'running').select('id')
  if (!claimed?.length) return NextResponse.json({ job })

  const requests = job.requests as LeadRequest[]
  let added = job.added as number, duplicated = job.duplicated as number
  try {
    for (const r of requests) {
      if (r.state !== 'pending' || !r.resultsUrl) continue
      let result
      try { result = await fetchLeadResults(r.resultsUrl) } catch { continue }
      if (!result) continue
      if (result.status === 'Failure') { r.state = 'failed'; r.error = 'Outscraper 查詢失敗'; continue }

      const leads = result.places.map(placeToLead).filter((x): x is IncomingOrg => !!x)
      const res = await upsertProspectOrgs(supabase, user.id, leads)
      added += res.added; duplicated += res.duplicated
      r.state = 'done'; r.found = leads.length; r.added = res.added
      if (result.places.length > 0) {
        await chargeUsage(user.id, result.places.length * LEAD_RECORD_COST, `[marketing] 名單蒐集 ${result.places.length} 筆（${r.query}）`)
      }
      // 下次從這次之後接續；抓到的比要求少代表已到底
      const nextSkip = result.places.length < r.limit ? MAX_PLACES_PER_QUERY : r.skip + r.limit
      const { data: cur } = await admin.from('lead_search_cursors').select('total_found')
        .eq('user_id', user.id).eq('query_key', r.queryKey).maybeSingle()
      await admin.from('lead_search_cursors').upsert({
        user_id: user.id, query_key: r.queryKey, next_skip: Math.min(nextSkip, MAX_PLACES_PER_QUERY),
        total_found: (cur?.total_found ?? 0) + leads.length, updated_at: new Date().toISOString(),
      })
    }
  } finally {
    const pending = requests.some(r => r.state === 'pending')
    // 超過 4 小時仍未完成（Outscraper 結果只保留 4 小時）視為失敗
    const stale = Date.now() - new Date(job.created_at).getTime() > 4 * 3600_000
    if (pending && stale) for (const r of requests) if (r.state === 'pending') { r.state = 'failed'; r.error = '查詢逾時' }
    await admin.from('lead_jobs').update({
      status: pending && !stale ? 'running' : 'done',
      requests, added, duplicated, updated_at: new Date().toISOString(),
    }).eq('id', id)
  }

  const { data: fresh } = await admin.from('lead_jobs').select('*').eq('id', id).maybeSingle()
  return NextResponse.json({ job: fresh })
}
