// Agent 以「建立任務的使用者」身分呼叫平台 API：用 admin 產生一次性登入連結並立即驗證，取得該使用者的 session，
// 轉成 @supabase/ssr 的 auth cookie 帶進內部請求；所有 API 照一般登入者的權限與 RLS 執行、計費也記在該使用者。
// session 只存在本程序記憶體，不寫入資料庫或日誌。
import { createClient } from '@supabase/supabase-js'
import { createChunks, stringToBase64URL } from '@supabase/ssr'
import { createAdminClient } from '@/lib/supabase/admin'
import { ACTIVE_COMPANY_COOKIE } from '@/lib/company/activeCompany'

const cache = new Map<string, { cookies: { name: string; value: string }[]; expiresAt: number }>()
const REFRESH_MARGIN_MS = 5 * 60_000

function storageKey(): string {
  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
  return `sb-${ref}-auth-token`
}

async function userSessionCookies(userId: string): Promise<{ name: string; value: string }[]> {
  const hit = cache.get(userId)
  if (hit && hit.expiresAt - REFRESH_MARGIN_MS > Date.now()) return hit.cookies

  const admin = createAdminClient()
  const { data: u, error: uErr } = await admin.auth.admin.getUserById(userId)
  const email = u?.user?.email
  if (uErr || !email) throw new Error('找不到使用者 Email，Agent 無法代為登入平台')
  const { data: link, error: linkErr } = await admin.auth.admin.generateLink({ type: 'magiclink', email })
  const tokenHash = link?.properties?.hashed_token
  if (linkErr || !tokenHash) throw new Error(`Agent 代登入失敗：${linkErr?.message ?? '無法產生登入憑證'}`)

  const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data, error } = await anon.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' })
  if (error || !data.session) throw new Error(`Agent 代登入失敗：${error?.message ?? '沒有取得 session'}`)

  const value = 'base64-' + stringToBase64URL(JSON.stringify(data.session))
  const cookies = createChunks(storageKey(), value)
  cache.set(userId, { cookies, expiresAt: (data.session.expires_at ?? 0) * 1000 || Date.now() + 50 * 60_000 })
  return cookies
}

async function companyIdOfOwner(ownerId: string): Promise<string | null> {
  const { data } = await createAdminClient().from('company_members')
    .select('company_id').eq('member_id', ownerId).eq('role', 'owner').eq('status', 'active').limit(1).maybeSingle()
  return (data?.company_id as string | undefined) ?? null
}

export interface PlatformResponse { status: number; ok: boolean; data: unknown }

/** 以使用者身分（並切到任務所屬公司）呼叫平台 API */
export async function callPlatformAsUser(
  userId: string, companyOwnerId: string | null, method: string, path: string,
  opts: { query?: Record<string, unknown>; body?: unknown; timeoutMs?: number } = {},
): Promise<PlatformResponse> {
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL
  if (!baseUrl) throw new Error('NEXT_PUBLIC_APP_URL 未設定')
  const cookies = [...await userSessionCookies(userId)]
  const companyId = companyOwnerId ? await companyIdOfOwner(companyOwnerId) : null
  if (companyId) cookies.push({ name: ACTIVE_COMPANY_COOKIE, value: companyId })

  const url = new URL(path, baseUrl)
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  const hasBody = method !== 'GET' && opts.body !== undefined
  const res = await fetch(url, {
    method,
    headers: {
      Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; '),
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      'X-Agent-Call': '1',
    },
    body: hasBody ? JSON.stringify(opts.body) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  })
  const text = await res.text()
  let data: unknown = text
  try { data = JSON.parse(text) } catch { /* 非 JSON 原樣回傳 */ }
  if (res.status === 401) cache.delete(userId)
  return { status: res.status, ok: res.ok, data }
}
