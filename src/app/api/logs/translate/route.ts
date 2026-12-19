import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { getUnitContext } from '@/lib/auth/unit-access'
import { marketingCompany } from '@/lib/marketing/company'
import { chainText } from '@/lib/ai/proxy-fallback'
import type { createAdminClient } from '@/lib/supabase/admin'

export const maxDuration = 60

const LANGS: Record<string, string> = { 'zh-TW': '台灣繁體中文', vi: 'Tiếng Việt（越南文）', en: 'English' }
const hash = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16)

type Admin = ReturnType<typeof createAdminClient>
type Tr = { title: string; summary: string; src: string }

async function translate(title: string, summary: string, target: string): Promise<{ title: string; summary: string }> {
  const res = await chainText('translate', {
    system: `你是專業翻譯。把使用者給的 JSON 內 title 與 summary 翻成${LANGS[target]}，保留原本的條列、換行、數字、品牌與人名；已經是目標語言的部分照原樣保留；不要加任何說明。只輸出 JSON：{"title":"...","summary":"..."}`,
    maxOutputTokens: 4000,
    messages: [{ role: 'user', content: JSON.stringify({ title, summary }) }],
  })
  const raw = res.text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const m = raw.match(/\{[\s\S]*\}/)
  const j = JSON.parse(m ? m[0] : raw) as { title?: string; summary?: string }
  return { title: String(j.title ?? title).trim() || title, summary: String(j.summary ?? summary).trim() || summary }
}

// POST /api/logs/translate
//   { scope, id, target }            → 翻譯日誌表裡的紀錄並快取（原文沒改就直接回快取）
//   { scope, title, summary, target } → 翻譯不在日誌表的事件（不快取）
export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => ({}))
  const scope = b?.scope === 'marketing' ? 'marketing' : b?.scope === 'rd' ? 'rd' : ''
  const target = LANGS[b?.target] ? String(b.target) : 'zh-TW'
  if (!scope) return NextResponse.json({ error: 'scope required' }, { status: 400 })

  let admin: Admin, ownerId: string
  if (scope === 'rd') {
    const ctx = await getUnitContext('rd')
    if (!ctx.ok) return NextResponse.json({ error: ctx.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: ctx.status })
    admin = ctx.admin; ownerId = ctx.ownerId
  } else {
    const c = await marketingCompany()
    if (!c) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    admin = c.admin; ownerId = c.ownerId
  }

  const id = String(b?.id ?? '').trim()
  const isUuid = /^[0-9a-f-]{36}$/i.test(id)
  try {
    if (!isUuid) {
      const title = String(b?.title ?? '').slice(0, 500)
      const summary = String(b?.summary ?? '').slice(0, 8000)
      if (!title.trim() && !summary.trim()) return NextResponse.json({ error: 'empty' }, { status: 400 })
      return NextResponse.json({ ok: true, ...(await translate(title, summary, target)) })
    }

    const table = scope === 'rd' ? 'rd_logs' : 'mkt_logs'
    const { data: log } = await admin.from(table).select('id, title, summary, translations').eq('id', id).eq('owner_id', ownerId).maybeSingle()
    if (!log) return NextResponse.json({ error: '找不到日誌' }, { status: 404 })
    const src = hash(`${log.title}\n${log.summary}`)
    const cache = (log.translations ?? {}) as Record<string, Tr>
    if (cache[target]?.src === src) return NextResponse.json({ ok: true, title: cache[target].title, summary: cache[target].summary, cached: true })

    const out = await translate(log.title ?? '', (log.summary ?? '').slice(0, 8000), target)
    await admin.from(table).update({ translations: { ...cache, [target]: { ...out, src } } }).eq('id', log.id)
    return NextResponse.json({ ok: true, ...out })
  } catch (e) {
    console.error('[logs/translate] failed:', e)
    return NextResponse.json({ error: '翻譯失敗，請稍後再試' }, { status: 500 })
  }
}
