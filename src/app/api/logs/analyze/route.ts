import { NextRequest, NextResponse } from 'next/server'
import { getUnitContext } from '@/lib/auth/unit-access'
import { marketingCompany } from '@/lib/marketing/company'
import { chainText } from '@/lib/ai/proxy-fallback'
import { extractFileText } from '@/lib/knowledge/extract'
import { LOG_BUCKET, cleanAttachments } from '@/lib/logs/attachments'
import type { createAdminClient } from '@/lib/supabase/admin'

export const maxDuration = 120

const MAX_IMAGES = 6
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_DOC_BYTES = 20 * 1024 * 1024
const MAX_DOC_CHARS = 12000
const MAX_TOTAL_CHARS = 40000
const IMG_EXT = /\.(png|jpe?g|gif|webp)$/i

const SYSTEM: Record<'rd' | 'marketing', string> = {
  rd: `你是連鎖茶飲品牌的資深研發主管。請根據這則研發日誌的內容與附件（圖片、文件），用繁體中文寫出分析：
一、重點摘要（3～5 點）
二、發現的問題或風險（配方、成本、品質、食安、流程等）
三、具體建議與下一步
只依據提供的內容分析，資料不足的地方直接說明，不可編造數據。約 300～500 字。`,
  marketing: `你是連鎖茶飲品牌的資深行銷總監。請根據這則行銷日誌的內容與附件（圖片、文件），用繁體中文寫出分析：
一、重點摘要（3～5 點）
二、發現的問題或風險（素材、文案、成效、預算、時程等）
三、具體建議與下一步
只依據提供的內容分析，資料不足的地方直接說明，不可編造數據。約 300～500 字。`,
}

type Admin = ReturnType<typeof createAdminClient>

// POST /api/logs/analyze { scope: 'rd' | 'marketing', id } → AI 讀日誌內容與附件，產出分析並存回日誌
export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => ({}))
  const scope = b?.scope === 'marketing' ? 'marketing' : b?.scope === 'rd' ? 'rd' : ''
  const id = String(b?.id ?? '').trim()
  if (!scope || !id) return NextResponse.json({ error: 'scope / id required' }, { status: 400 })

  let admin: Admin, ownerId: string, userId: string
  if (scope === 'rd') {
    const ctx = await getUnitContext('rd')
    if (!ctx.ok) return NextResponse.json({ error: ctx.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: ctx.status })
    admin = ctx.admin; ownerId = ctx.ownerId; userId = ctx.userId
  } else {
    const c = await marketingCompany()
    if (!c) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    admin = c.admin; ownerId = c.ownerId; userId = c.userId
  }

  const table = scope === 'rd' ? 'rd_logs' : 'mkt_logs'
  const { data: log } = await admin.from(table).select('id, title, summary, user_name, attachments, created_at')
    .eq('id', id).eq('owner_id', ownerId).maybeSingle()
  if (!log) return NextResponse.json({ error: '找不到日誌' }, { status: 404 })

  const files = cleanAttachments(log.attachments, '')
  const images: { image: Uint8Array; mediaType: string }[] = []
  const docs: string[] = []
  const skipped: string[] = []
  let total = 0

  for (const f of files) {
    const isImg = f.type.startsWith('image/') ? /^image\/(png|jpeg|gif|webp)$/.test(f.type) : IMG_EXT.test(f.name)
    if (isImg) {
      if (images.length >= MAX_IMAGES || f.size > MAX_IMAGE_BYTES) { skipped.push(`${f.name}（圖片過大或過多）`); continue }
    } else if (f.size > MAX_DOC_BYTES) { skipped.push(`${f.name}（檔案過大）`); continue }

    const { data: blob, error } = await admin.storage.from(LOG_BUCKET).download(f.path)
    if (error || !blob) { skipped.push(`${f.name}（讀取失敗）`); continue }
    const buf = await blob.arrayBuffer()

    if (isImg) {
      const ext = f.name.toLowerCase().split('.').pop()
      const mediaType = f.type || (ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg')
      images.push({ image: new Uint8Array(buf), mediaType })
      continue
    }
    const text = await extractFileText(f.name, buf).catch(() => null)
    if (!text?.trim()) { skipped.push(`${f.name}（無法讀取文字）`); continue }
    const room = Math.max(0, MAX_TOTAL_CHARS - total)
    if (!room) { skipped.push(`${f.name}（內容過長，已略過）`); continue }
    const clip = text.trim().slice(0, Math.min(MAX_DOC_CHARS, room))
    total += clip.length
    docs.push(`【附件：${f.name}】\n${clip}${clip.length < text.trim().length ? '\n（以下省略）' : ''}`)
  }

  const prompt = [
    `日誌標題：${log.title}`,
    `建立者：${log.user_name || '同仁'}　建立時間：${new Date(log.created_at).toLocaleString('zh-TW', { timeZone: 'Asia/Ho_Chi_Minh' })}`,
    `日誌內容：\n${log.summary || '（無）'}`,
    ...docs,
    images.length ? `另附 ${images.length} 張圖片，請一併判讀。` : '',
    skipped.length ? `以下附件未納入分析：${skipped.join('、')}` : '',
  ].filter(Boolean).join('\n\n')

  try {
    const res = await chainText(images.length ? 'vision' : 'analysis', {
      system: SYSTEM[scope],
      maxOutputTokens: 2000,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          ...images.map(i => ({ type: 'image' as const, image: i.image, mediaType: i.mediaType })),
        ],
      }],
    })
    const analysis = res.text.trim()
    if (!analysis) return NextResponse.json({ error: 'AI 沒有回覆內容' }, { status: 502 })

    const { data: prof } = await admin.from('profiles').select('full_name, email').eq('id', userId).maybeSingle()
    const by = String(prof?.full_name || prof?.email || '').trim() || '同仁'
    const at = new Date().toISOString()
    await admin.from(table).update({ ai_analysis: analysis, ai_analyzed_at: at, ai_analyzed_by: by }).eq('id', log.id)
    return NextResponse.json({ ok: true, analysis, ai_analyzed_at: at, ai_analyzed_by: by, skipped })
  } catch (e) {
    console.error('[logs/analyze] failed:', e)
    return NextResponse.json({ error: 'AI 分析失敗，請稍後再試' }, { status: 500 })
  }
}
