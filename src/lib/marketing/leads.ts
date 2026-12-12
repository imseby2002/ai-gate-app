// 只抓名單模式：Outscraper Google Maps 搜尋＋Leads & Contacts 附加查詢（leads_n_contacts，從店家官網找 Email、社群、電話）。
// API 依官方文件 https://docs.outscraper.com/endpoints/google-maps-search/ 與 /endpoints/requests-requestid/：
//   GET https://api.outscraper.cloud/google-maps-search?query=&limit=&skipPlaces=&async=true&enrichment=leads_n_contacts
//   → 202 { id, status: 'Pending', results_location }；之後 GET results_location 取得 { status: 'Success' | 'Failure', data: [[place…]] }
// 附加查詢的輸出欄位名稱文件未列，這裡掃描每筆資料的所有欄位抽出 Email、電話與社群網址。
import { normalizePhone, type IncomingOrg } from '@/lib/marketing/prospect-store'
import { OUTSCRAPER_RECORD_COST } from '@/lib/marketing/billing'

export const OUTSCRAPER_BASE = 'https://api.outscraper.cloud'
/** Google 地圖每個查詢最多 500 筆，skipPlaces 必須是 20 的倍數 */
export const MAX_PLACES_PER_QUERY = 500
export { LEAD_COUNT_OPTIONS } from '@/lib/marketing/leads-shared'
export const MAX_KEYWORDS = 5
// 地圖每筆＋聯絡方式附加查詢（Outscraper 公開價格：Emails & Contacts 每千網域 3 美元，以每筆計）
export const LEADS_ENRICH_COST = 0.003
export const LEAD_RECORD_COST = OUTSCRAPER_RECORD_COST + LEADS_ENRICH_COST

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-zA-Z]{2,}/g
const EMAIL_BLOCK = /example|noreply|no-reply|sentry|wixpress|\.png|\.jpg|\.webp|domain\.com/i

export function splitKeywords(keywords: string): string[] {
  return [...new Set(keywords.split(/[,，\n;；]+/).map(k => k.trim()).filter(Boolean))].slice(0, MAX_KEYWORDS)
}

export function queryKey(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ')
}

/** 把一筆地圖資料（含附加查詢欄位）轉成名單主檔格式 */
export function placeToLead(p: Record<string, unknown>): IncomingOrg | null {
  const name = typeof p.name === 'string' ? p.name.trim() : ''
  if (!name) return null

  const emails = new Set<string>()
  const phones = new Set<string>()
  let facebook = '', instagram = '', line = '', youtube = '', tiktok = ''

  const visit = (key: string, v: unknown, depth: number) => {
    if (v == null || depth > 3) return
    if (Array.isArray(v)) { v.forEach(x => visit(key, x, depth + 1)); return }
    if (typeof v === 'object') { for (const [k, x] of Object.entries(v as Record<string, unknown>)) visit(k, x, depth + 1); return }
    if (typeof v !== 'string') return
    const s = v.trim()
    if (!s) return
    for (const m of s.match(EMAIL_RE) ?? []) if (!EMAIL_BLOCK.test(m) && m.length < 80) emails.add(m.toLowerCase())
    if (/phone/i.test(key) && /\d{6,}/.test(s.replace(/\D/g, ''))) phones.add(s)
    if (/^https?:\/\//i.test(s)) {
      if (!facebook && /facebook\.com|fb\.com|fb\.me/i.test(s)) facebook = s
      else if (!instagram && /instagram\.com/i.test(s)) instagram = s
      else if (!line && /line\.me|lin\.ee/i.test(s)) line = s
      else if (!youtube && /youtube\.com|youtu\.be/i.test(s)) youtube = s
      else if (!tiktok && /tiktok\.com/i.test(s)) tiktok = s
    }
  }
  // 不掃描評論、照片等大型欄位
  for (const [k, v] of Object.entries(p)) {
    if (/review|photo|popular_times|working_hours|posts|about|reviews_per_score|street_view|logo/i.test(k)) continue
    visit(k, v, 0)
  }

  const phone = typeof p.phone === 'string' && p.phone ? p.phone : [...phones][0]
  const website = (typeof p.website === 'string' && p.website) || (typeof p.site === 'string' && p.site) || undefined
  return {
    name,
    phone: phone || undefined,
    phoneNormalized: normalizePhone(phone || undefined),
    phones: [...phones].slice(0, 5),
    email: [...emails][0],
    emails: [...emails].slice(0, 5),
    facebook: facebook || undefined,
    instagram: instagram || undefined,
    line: line || undefined,
    youtube: youtube || undefined,
    tiktok: tiktok || undefined,
    website,
    address: (typeof p.address === 'string' && p.address) || (typeof p.full_address === 'string' && p.full_address) || undefined,
    rawCategory: (typeof p.category === 'string' && p.category) || (typeof p.type === 'string' && p.type) || undefined,
    aiCategory: (typeof p.category === 'string' && p.category) || '',
    rating: typeof p.rating === 'number' ? p.rating : undefined,
    lat: typeof p.latitude === 'number' ? p.latitude : undefined,
    lng: typeof p.longitude === 'number' ? p.longitude : undefined,
    source: 'leads',
  }
}

/** 送出一個非同步地圖查詢，回傳 requestId 與結果網址 */
export async function submitLeadSearch(query: string, limit: number, skip: number, language?: string) {
  const key = process.env.OUTSCRAPER_API_KEY
  if (!key) throw new Error('OUTSCRAPER_API_KEY 未設定')
  const build = (withLang: boolean) => {
    const url = new URL(`${OUTSCRAPER_BASE}/google-maps-search`)
    url.searchParams.set('query', query)
    url.searchParams.set('limit', String(limit))
    url.searchParams.set('skipPlaces', String(skip))
    url.searchParams.set('async', 'true')
    url.searchParams.set('dropDuplicates', 'true')
    url.searchParams.append('enrichment', 'leads_n_contacts')
    if (withLang && language) url.searchParams.set('language', language)
    return url
  }
  let res = await fetch(build(true), { headers: { 'X-API-KEY': key }, signal: AbortSignal.timeout(30_000) })
  // 語言代碼不被接受時改用預設語言再送一次
  if (res.status === 422 && language) res = await fetch(build(false), { headers: { 'X-API-KEY': key }, signal: AbortSignal.timeout(30_000) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.id) throw new Error(`Outscraper ${res.status}：${data.errorMessage || data.error || data.message || '送出查詢失敗'}`)
  return { requestId: String(data.id), resultsUrl: String(data.results_location || `${OUTSCRAPER_BASE}/requests/${data.id}`) }
}

/** 取得非同步查詢結果；還沒完成回傳 null */
export async function fetchLeadResults(resultsUrl: string): Promise<{ status: 'Success' | 'Failure'; places: Record<string, unknown>[] } | null> {
  const key = process.env.OUTSCRAPER_API_KEY
  if (!key) throw new Error('OUTSCRAPER_API_KEY 未設定')
  const res = await fetch(resultsUrl, { headers: { 'X-API-KEY': key }, signal: AbortSignal.timeout(60_000) })
  if (res.status === 204) return { status: 'Failure', places: [] }
  const data = await res.json().catch(() => ({}))
  if (data.status === 'Success') return { status: 'Success', places: ((data.data ?? []) as unknown[]).flat() as Record<string, unknown>[] }
  if (data.status === 'Failure') return { status: 'Failure', places: [] }
  return null
}

/** UI 語言 → Outscraper language 參數 */
export function outscraperLanguage(lang?: string): string | undefined {
  return ({ 'zh-TW': 'zh-TW', 'zh-CN': 'zh-CN', en: 'en', vi: 'vi' } as Record<string, string>)[lang ?? ''] ?? undefined
}
