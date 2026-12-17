/**
 * 名單同步到 Meta 自訂廣告受眾（客戶名單）
 * GET  /api/marketing/leads/meta-audience        → 廣告帳戶現有的客戶名單受眾
 * POST /api/marketing/leads/meta-audience { ids, audienceId?, name? } → 建立或加入受眾，回傳受眾 ID 與上傳筆數
 * 憑證沿用行銷自動化「平台設定」的 Facebook（系統使用者權杖需含 ads_management）
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getBnbContext } from '@/lib/bnb/context'
import { loadMarketingPublishAccounts } from '@/lib/channels/resolve'
import {
  META_AUDIENCE_TERMS_ERROR, addAudienceUsers, createCustomAudience, listCustomAudiences, metaAdsCredsFrom, type MetaAdsCreds,
} from '@/lib/marketing/meta-ads'
import { metaHashedRows } from '@/lib/marketing/ad-audience-hash'

export const maxDuration = 120

async function loadCreds(supabase: Awaited<ReturnType<typeof createClient>>, ownerId: string): Promise<MetaAdsCreds | null> {
  const publishAccounts = await loadMarketingPublishAccounts(ownerId)
  let creds = metaAdsCredsFrom(publishAccounts.Facebook?.credentials)
  if (!creds) {
    const { data: row } = await supabase.from('social_platform_credentials')
      .select('credentials').eq('user_id', ownerId).eq('platform', 'Facebook').maybeSingle()
    creds = metaAdsCredsFrom(row?.credentials as Record<string, string> | null)
  }
  return creds
}

function metaError(e: unknown) {
  const err = e as Error & { subcode?: number }
  if (err.subcode === META_AUDIENCE_TERMS_ERROR) {
    return NextResponse.json({ error: '此廣告帳戶尚未接受 Meta「自訂廣告受眾條款」，請先在廣告管理員建立一次客戶名單受眾並同意條款後再試', code: 'terms' }, { status: 400 })
  }
  return NextResponse.json({ error: err.message || String(e) }, { status: 502 })
}

const NO_CREDS = '請先到「平台連結設定」的 Facebook 填入具 ads_management 權限的系統使用者權杖、粉專 ID 與廣告帳戶 ID'

export async function GET() {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase, 'cs')
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const creds = await loadCreds(supabase, ctx.ownerId)
  if (!creds) return NextResponse.json({ error: NO_CREDS, code: 'no_creds' }, { status: 400 })
  try {
    return NextResponse.json({ audiences: await listCustomAudiences(creds), adAccountId: creds.adAccountId })
  } catch (e) { return metaError(e) }
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const ctx = await getBnbContext(supabase, 'cs')
  if (!user || !ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json().catch(() => ({})) as { ids?: string[]; audienceId?: string; name?: string }
  const ids = Array.isArray(body.ids) ? body.ids.filter(x => typeof x === 'string').slice(0, 50000) : []
  if (ids.length === 0) return NextResponse.json({ error: '沒有要上傳的名單' }, { status: 400 })

  const creds = await loadCreds(supabase, ctx.ownerId)
  if (!creds) return NextResponse.json({ error: NO_CREDS, code: 'no_creds' }, { status: 400 })

  // 只讀自己的名單
  const leads: { email?: string; emails?: string[]; phoneE164?: string | null }[] = []
  for (let i = 0; i < ids.length; i += 500) {
    const { data } = await supabase.from('prospect_orgs').select('phone_normalized, raw')
      .eq('user_id', user.id).in('id', ids.slice(i, i + 500))
    for (const r of data ?? []) {
      const raw = (r.raw ?? {}) as { email?: string; emails?: string[] }
      leads.push({ email: raw.email, emails: raw.emails, phoneE164: r.phone_normalized })
    }
  }
  const rows = metaHashedRows(leads)
  if (rows.length === 0) return NextResponse.json({ error: '選取的名單沒有可用的 Email 或電話' }, { status: 400 })

  try {
    let audienceId = String(body.audienceId ?? '').trim()
    let created = false
    if (!audienceId) {
      const name = String(body.name ?? '').trim().slice(0, 100) || `AI-GATE 名單 ${new Date().toISOString().slice(0, 10)}`
      audienceId = await createCustomAudience(creds, name, 'AI-GATE 名單蒐集匯入（業者自行蒐集的聯絡資料）')
      created = true
    }
    const { received } = await addAudienceUsers(creds, audienceId, rows)
    return NextResponse.json({ audienceId, created, sent: rows.length, received })
  } catch (e) { return metaError(e) }
}
