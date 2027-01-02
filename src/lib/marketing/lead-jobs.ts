// 名單蒐集任務（Google 地圖店家＋官網聯絡方式，Outscraper 非同步查詢）：建立與處理。
// 行銷中心「名單蒐集」API 與 AI Agent 的名單工具共用。
import { createAdminClient } from '@/lib/supabase/admin'
import { chargeUsage } from '@/lib/marketing/billing'
import { upsertProspectOrgs, type IncomingOrg } from '@/lib/marketing/prospect-store'
import {
  LEAD_RECORD_COST, MAX_PLACES_PER_QUERY,
  fetchLeadResults, outscraperLanguage, placeToLead, queryKey, submitLeadSearch,
} from '@/lib/marketing/leads'

type Admin = ReturnType<typeof createAdminClient>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

export type LeadRequest = {
  queryKey: string; query: string; skip: number; limit: number
  requestId?: string; resultsUrl?: string
  state: 'pending' | 'done' | 'failed' | 'exhausted'
  found?: number; added?: number; error?: string
}

/** 每個關鍵字送一個非同步查詢，從上次停下的位置接續；回傳建立的任務 */
export async function createLeadJob(
  admin: Admin, userId: string, params: { keywords: string[]; location: string; count: number; language?: string | null },
) {
  const requests: LeadRequest[] = []
  for (const kw of params.keywords) {
    const query = `${kw} ${params.location}`.trim()
    const qk = queryKey(query)
    const { data: cursor } = await admin.from('lead_search_cursors').select('next_skip')
      .eq('user_id', userId).eq('query_key', qk).maybeSingle()
    const skip = cursor?.next_skip ?? 0
    const limit = Math.min(params.count, MAX_PLACES_PER_QUERY - skip)
    if (limit <= 0) {
      requests.push({ queryKey: qk, query, skip, limit: 0, state: 'exhausted' })
      continue
    }
    try {
      const r = await submitLeadSearch(query, limit, skip, outscraperLanguage(params.language ?? undefined))
      requests.push({ queryKey: qk, query, skip, limit, ...r, state: 'pending' })
    } catch (e) {
      requests.push({ queryKey: qk, query, skip, limit, state: 'failed', error: e instanceof Error ? e.message : String(e) })
    }
  }

  const allDone = requests.every(r => r.state !== 'pending')
  const { data: job, error } = await admin.from('lead_jobs').insert({
    user_id: userId,
    status: allDone ? 'done' : 'running',
    params: { keywords: params.keywords, location: params.location, count: params.count, language: params.language ?? null },
    requests,
  }).select('*').single()
  if (error) throw new Error(error.message)
  return job
}

/**
 * 處理執行中的任務：完成的查詢寫入名單主檔（去重）並依實際筆數扣點。
 * db 用來寫名單主檔（網頁用使用者 session、Agent 用 admin）；回傳最新任務，找不到回 null。
 */
export async function processLeadJob(db: Db, admin: Admin, userId: string, id: string) {
  const { data: job } = await admin.from('lead_jobs').select('*').eq('id', id).eq('user_id', userId).maybeSingle()
  if (!job) return null
  if (job.status !== 'running') return job

  // 搶處理權，避免同時兩次輪詢重複寫入與扣點
  const { data: claimed } = await admin.from('lead_jobs')
    .update({ status: 'processing', updated_at: new Date().toISOString() })
    .eq('id', id).eq('status', 'running').select('id')
  if (!claimed?.length) return job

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
      const res = await upsertProspectOrgs(db, userId, leads)
      added += res.added; duplicated += res.duplicated
      r.state = 'done'; r.found = leads.length; r.added = res.added
      if (result.places.length > 0) {
        await chargeUsage(userId, result.places.length * LEAD_RECORD_COST, `[marketing] 名單蒐集 ${result.places.length} 筆（${r.query}）`)
      }
      // 下次從這次之後接續；抓到的比要求少代表已到底
      const nextSkip = result.places.length < r.limit ? MAX_PLACES_PER_QUERY : r.skip + r.limit
      const { data: cur } = await admin.from('lead_search_cursors').select('total_found')
        .eq('user_id', userId).eq('query_key', r.queryKey).maybeSingle()
      await admin.from('lead_search_cursors').upsert({
        user_id: userId, query_key: r.queryKey, next_skip: Math.min(nextSkip, MAX_PLACES_PER_QUERY),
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
  return fresh
}
