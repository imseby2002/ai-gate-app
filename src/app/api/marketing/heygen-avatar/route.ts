/**
 * GET  /api/marketing/heygen-avatar          → 列出可用 avatars & voices
 * POST /api/marketing/heygen-avatar          → 提交影片生成任務
 * GET  /api/marketing/heygen-avatar?videoId= → 查詢任務狀態
 *
 * HeyGen API v3（v1/v2 已於 2026-10-31 停止支援）:
 *   https://developers.heygen.com/endpoint-version-comparison
 *
 * Env: HEYGEN_API_KEY
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { chargeUsage, estimateSpeechSeconds, heygenVideoCost, precheckUsage } from '@/lib/marketing/billing'
import { getMarketingEntitlements } from '@/lib/marketing/entitlements'
import { enginesForAvatar, isHeyGenEngine, type HeyGenEngine } from '@/lib/marketing/heygen-engines'

const HEYGEN_BASE = 'https://api.heygen.com'

// ── helpers ────────────────────────────────────────────────────────────────────
function heygenHeaders() {
  const key = process.env.HEYGEN_API_KEY
  if (!key) throw new Error('HEYGEN_API_KEY 未設定')
  return { 'X-Api-Key': key, 'Content-Type': 'application/json' }
}

type Page = { data?: Record<string, unknown>[]; has_more?: boolean; next_token?: string | null }

// v3 列表為 cursor 分頁，最多抓 maxPages 頁
async function fetchPages(path: string, params: Record<string, string>, headers: Record<string, string>, maxPages = 10) {
  const out: Record<string, unknown>[] = []
  let token: string | null = null
  for (let i = 0; i < maxPages; i++) {
    const qs = new URLSearchParams(params)
    if (token) qs.set('token', token)
    const res = await fetch(`${HEYGEN_BASE}${path}?${qs}`, { headers })
    if (!res.ok) return { ok: false as const, status: res.status, items: out }
    const page = (await res.json()) as Page
    out.push(...(page.data ?? []))
    if (!page.has_more || !page.next_token) break
    token = page.next_token
  }
  return { ok: true as const, status: 200, items: out }
}

const VOICE_LANGS = ['zh', 'en', 'vi', 'ja', 'ko']
const VOICE_LANG_NAMES = /chinese|mandarin|cantonese|english|vietnamese|japanese|korean/i

// ── GET: list avatars / voices OR poll video status ─────────────────────────
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const videoId = searchParams.get('videoId')
  const type    = searchParams.get('type') // 'avatars' | 'voices'

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const headers = heygenHeaders()

    // ── Poll video status ─────────────────────────────────────────────────────
    if (videoId) {
      const res = await fetch(`${HEYGEN_BASE}/v3/videos/${encodeURIComponent(videoId)}`, { headers })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        return NextResponse.json({ error: err?.message ?? `HeyGen 查詢失敗 (${res.status})` }, { status: res.status })
      }
      const data = await res.json()
      const video = data?.data ?? data
      const raw: string = video?.status ?? 'processing'
      const status = raw === 'pending' ? 'processing' : raw
      const videoUrl: string = video?.video_url ?? ''
      if (status === 'failed') {
        return NextResponse.json({ status, videoUrl: '', error: video?.failure_message ?? video?.failure_code ?? 'HeyGen 生成失敗' })
      }

      // If completed, download and store in Supabase
      if (status === 'completed' && videoUrl) {
        const ext = videoUrl.split('?')[0].endsWith('.mp4') ? 'mp4' : 'mp4'
        const fileName = `${user.id}/avatar-${videoId}.${ext}`

        // Check if already uploaded
        const { data: existing } = await supabase.storage.from('marketing-assets').list(user.id, {
          search: `avatar-${videoId}`,
        })
        let publicUrl = videoUrl
        if (!existing || existing.length === 0) {
          try {
            const videoRes = await fetch(videoUrl)
            const buffer = await videoRes.arrayBuffer()
            const { error: uploadErr } = await supabase.storage
              .from('marketing-assets')
              .upload(fileName, buffer, { contentType: 'video/mp4', upsert: true })
            if (!uploadErr) {
              const { data: { publicUrl: pu } } = supabase.storage.from('marketing-assets').getPublicUrl(fileName)
              publicUrl = pu
            }
          } catch (_) {
            // keep original URL on upload failure
          }
        } else {
          const { data: { publicUrl: pu } } = supabase.storage.from('marketing-assets').getPublicUrl(fileName)
          publicUrl = pu
        }
        return NextResponse.json({ status: 'completed', videoUrl: publicUrl })
      }

      return NextResponse.json({ status, videoUrl })
    }

    // ── List avatars（v3 looks：id 即 POST /v3/videos 的 avatar_id）────────────
    if (type === 'avatars') {
      const [mine, pub] = await Promise.all([
        fetchPages('/v3/avatars/looks', { ownership: 'private', limit: '50' }, headers),
        fetchPages('/v3/avatars/looks', { ownership: 'public', limit: '50' }, headers),
      ])
      if (!mine.ok && !pub.ok) return NextResponse.json({ error: `HeyGen avatars 失敗 (${pub.status})` }, { status: pub.status })
      const seen = new Set<string>()
      const avatars = [...mine.items, ...pub.items]
        .filter(a => !a.status || a.status === 'completed')
        .filter(a => { const id = String(a.id ?? ''); if (!id || seen.has(id)) return false; seen.add(id); return true })
        .map(a => ({
          id: a.id,
          name: a.name ?? a.id,
          preview: a.preview_image_url ?? '',
          gender: a.gender ?? '',
          avatarType: a.avatar_type ?? '',
          engines: enginesForAvatar(a.supported_api_engines as string[] | undefined),
        }))
      return NextResponse.json({ avatars })
    }

    // ── List voices（v3 /models/audio/voices）────────────────────────────────
    if (type === 'voices') {
      const [mine, pub] = await Promise.all([
        fetchPages('/v3/models/audio/voices', { type: 'private', limit: '100' }, headers),
        fetchPages('/v3/models/audio/voices', { type: 'public', limit: '100' }, headers),
      ])
      if (!mine.ok && !pub.ok) return NextResponse.json({ error: `HeyGen voices 失敗 (${pub.status})` }, { status: pub.status })
      const all = [...mine.items, ...pub.items].filter(v => !v.status || v.status === 'ACTIVE')
      const langOk = (v: Record<string, unknown>) => {
        const loc = String(v.locale ?? v.language ?? '').toLowerCase()
        return VOICE_LANGS.includes(loc.slice(0, 2)) || VOICE_LANG_NAMES.test(String(v.language ?? ''))
      }
      const filtered = all.filter(langOk)
      const seen = new Set<string>()
      const voices = (filtered.length ? filtered : all)
        .filter(v => { const id = String(v.voice_id ?? ''); if (!id || seen.has(id)) return false; seen.add(id); return true })
        .map(v => ({
          id: v.voice_id,
          name: v.name ?? v.voice_id,
          language: v.language ?? v.locale ?? '',
          gender: v.gender ?? '',
          preview: v.preview_audio_url ?? '',
        }))
      return NextResponse.json({ voices })
    }

    return NextResponse.json({ error: '請指定 type=avatars 或 type=voices 或 videoId=...' }, { status: 400 })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}

// ── POST: submit video generation ──────────────────────────────────────────────
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const {
    avatarId,
    voiceId,
    script,
    ratio = '16:9',     // '16:9' | '9:16' | '1:1'
    engine: engineIn,
  } = body
  // 模型（engine）：沒帶或不認得時用 Avatar IV（HeyGen 預設）
  const engine: HeyGenEngine = isHeyGenEngine(engineIn) ? engineIn : 'avatar_iv'

  if (!avatarId) return NextResponse.json({ error: '請選擇主播 Avatar' }, { status: 400 })
  if (!voiceId)  return NextResponse.json({ error: '請選擇聲音' }, { status: 400 })
  if (!script?.trim()) return NextResponse.json({ error: '腳本不可為空' }, { status: 400 })

  const { plan, features } = await getMarketingEntitlements(supabase, user.id)
  if (!features.avatarMarketing) {
    return NextResponse.json({ error: '目前方案未開放主播行銷，請升級至 MAX 方案', plan }, { status: 403 })
  }

  // 查主播類型與可用模型，避免送出不支援的模型
  let avatarType = ''
  try {
    const look = await fetch(`${HEYGEN_BASE}/v3/avatars/looks/${encodeURIComponent(avatarId)}`, { headers: heygenHeaders() })
    if (look.ok) {
      const j = await look.json()
      const item = (j?.data ?? j) as Record<string, unknown>
      avatarType = String(item?.avatar_type ?? '')
      const supported = enginesForAvatar(item?.supported_api_engines as string[] | undefined)
      if (!supported.includes(engine)) {
        return NextResponse.json({ error: `這位主播不支援 ${engine}，可用：${supported.join('、')}` }, { status: 400 })
      }
    }
  } catch { /* 查不到就照使用者選的送出 */ }

  // 依腳本估算影片秒數 × 所選模型每秒成本 × 方案倍率扣點
  const costUsd = heygenVideoCost(script, engine, avatarType)
  const insufficient = await precheckUsage(user.id, costUsd)
  if (insufficient) return NextResponse.json(insufficient, { status: 402 })

  const aspectRatio = ['16:9', '9:16', '1:1', '4:5', '5:4'].includes(ratio) ? ratio : '16:9'

  try {
    const headers = heygenHeaders()

    const payload = {
      type: 'avatar',
      avatar_id: avatarId,
      voice_id: voiceId,
      script,
      aspect_ratio: aspectRatio,
      engine: { type: engine },
      // Avatar 6 只支援 1080p／2K
      ...(engine.startsWith('heygen-avatar-6') ? { resolution: '1080p' } : {}),
    }

    const res = await fetch(`${HEYGEN_BASE}/v3/videos`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })

    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      return NextResponse.json(
        { error: err?.error?.message || err?.message || (typeof err?.error === 'string' ? err.error : '') || `HeyGen 提交失敗 (${res.status})` },
        { status: res.status },
      )
    }

    const data = await res.json()
    const videoId: string = data?.data?.video_id ?? data?.video_id ?? ''
    if (!videoId) return NextResponse.json({ error: 'HeyGen 未回傳 video_id' }, { status: 500 })

    const cost = await chargeUsage(user.id, costUsd, `[marketing] 主播行銷影片 HeyGen ${engine} 約 ${estimateSpeechSeconds(script)} 秒`)
    return NextResponse.json({ videoId, status: 'processing', cost })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
