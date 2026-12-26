import { NextRequest, NextResponse } from 'next/server'
import { generateText } from 'ai'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMeetingActor } from '@/lib/meeting/access'
import { getMeetingModel, type MeetingModel } from '@/lib/meeting/ai-model'
import { trackAiUsage } from '@/lib/ai/universal-tracker'

export const maxDuration = 300

export interface MeetingSummary {
  overview: string
  key_points: string[]
  decisions: string[]
  action_items: { task: string; owner: string; due: string }[]
  open_questions: string[]
  topics: { title: string; summary: string }[]
}

const CHUNK = 24000

export type SummaryLang = 'zh-TW' | 'vi' | 'en'
const pickLang = (v: unknown): SummaryLang => (v === 'vi' || v === 'en' ? v : 'zh-TW')

const OUT: Record<SummaryLang, { rule: string; role: string }> = {
  'zh-TW': { rule: '一律用台灣繁體中文輸出；越南文、英文發言也要整理成中文，人名、店名、品名保留原文。', role: '你是會議記錄整理助理，替總經理整理會議重點。' },
  vi: { rule: 'Toàn bộ nội dung xuất ra bằng tiếng Việt (giá trị JSON viết bằng tiếng Việt); phát biểu tiếng Trung, tiếng Anh cũng phải tóm tắt sang tiếng Việt; giữ nguyên tên người, tên cửa hàng, tên sản phẩm.', role: '你是會議記錄整理助理，替管理階層整理會議重點，輸出語言為越南文。' },
  en: { rule: 'Write every JSON value in English; summarize Chinese and Vietnamese speech in English; keep names of people, stores and products as spoken.', role: '你是會議記錄整理助理，替管理階層整理會議重點，輸出語言為英文。' },
}

const FORMAT = `只輸出一個 JSON 物件（不要 markdown 區塊、不要說明），欄位：
{
  "overview": "3～5 句的會議總結",
  "key_points": ["重點，每點一句"],
  "decisions": ["會議中確定的決議"],
  "action_items": [{"task": "要做的事", "owner": "負責人（逐字稿沒提到就留空字串）", "due": "期限（沒提到就留空字串）"}],
  "open_questions": ["尚未解決、需要後續確認的問題"],
  "topics": [{"title": "議題", "summary": "這個議題討論了什麼、結論是什麼"}]
}`

const RULES = (lang: SummaryLang) => `規則：
1. ${OUT[lang].rule}
2. 只根據逐字稿內容，不可編造；沒有的欄位給空陣列。
3. 逐字稿是語音辨識結果，可能有錯字，依前後文理解，但不確定的數字、人名不要自行補。
4. 精簡、具體，保留數字、金額、日期、門市名稱。`

async function ask(inst: MeetingModel, system: string, prompt: string) {
  const res = await generateText({ model: inst.model, system, prompt, maxOutputTokens: 4000 })
  const usage = (res as unknown as { usage?: { inputTokens?: number; outputTokens?: number } }).usage ?? {}
  if (usage.inputTokens || usage.outputTokens) {
    void trackAiUsage({ feature: 'meeting', modelId: inst.modelId, inputTokens: Number(usage.inputTokens ?? 0), outputTokens: Number(usage.outputTokens ?? 0), sourceChannel: inst.channel as never })
  }
  return res.text
}

function parse(text: string): MeetingSummary {
  const s = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  const j = JSON.parse(s) as Partial<MeetingSummary>
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(x => String(x ?? '').trim()).filter(Boolean) : [])
  return {
    overview: String(j.overview ?? '').trim(),
    key_points: arr(j.key_points),
    decisions: arr(j.decisions),
    action_items: Array.isArray(j.action_items)
      ? j.action_items.map(a => ({ task: String(a?.task ?? '').trim(), owner: String(a?.owner ?? '').trim(), due: String(a?.due ?? '').trim() })).filter(a => a.task)
      : [],
    open_questions: arr(j.open_questions),
    topics: Array.isArray(j.topics)
      ? j.topics.map(t => ({ title: String(t?.title ?? '').trim(), summary: String(t?.summary ?? '').trim() })).filter(t => t.title || t.summary)
      : [],
  }
}

// GET /api/meeting/summary?meetingId=  讀取已整理的結果
export async function GET(req: NextRequest) {
  const sp = new URL(req.url).searchParams
  const meetingId = sp.get('meetingId') ?? ''
  const lang = pickLang(sp.get('lang'))
  const actor = await resolveMeetingActor(req, meetingId)
  if (!actor || actor.kind !== 'user') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const admin = createAdminClient()
  const [{ data: m }, { count }] = await Promise.all([
    admin.from('meetings').select('ai_summary, ai_summary_at, ai_summary_lines, ai_summaries').eq('id', meetingId).maybeSingle(),
    admin.from('meeting_lines').select('id', { count: 'exact', head: true }).eq('meeting_id', meetingId),
  ])
  if (lang === 'zh-TW') return NextResponse.json({ lang, summary: m?.ai_summary ?? null, at: m?.ai_summary_at ?? null, lines: m?.ai_summary_lines ?? 0, total: count ?? 0 })
  const e = ((m?.ai_summaries ?? {}) as Record<string, { summary?: MeetingSummary; at?: string; lines?: number }>)[lang]
  return NextResponse.json({ lang, summary: e?.summary ?? null, at: e?.at ?? null, lines: e?.lines ?? 0, total: count ?? 0 })
}

// POST /api/meeting/summary { meetingId }  以 AI 整理整場逐字稿
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const meetingId = String(body?.meetingId ?? '')
  const lang = pickLang(body?.lang)
  const actor = await resolveMeetingActor(req, meetingId)
  if (!actor || actor.kind !== 'user') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const inst = getMeetingModel()
  if (!inst) return NextResponse.json({ error: '未設定 AI 模型' }, { status: 500 })

  const admin = createAdminClient()
  const all: { speaker_name: string | null; content: string; created_at: string }[] = []
  for (let off = 0; off < 20000; off += 1000) {
    const { data, error } = await admin.from('meeting_lines').select('speaker_name, content, created_at')
      .eq('meeting_id', meetingId).order('created_at', { ascending: true }).range(off, off + 999)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    all.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  if (!all.length) return NextResponse.json({ error: '這場會議還沒有逐字稿' }, { status: 400 })

  const { data: m } = await admin.from('meetings').select('title, context_keywords, created_at').eq('id', meetingId).maybeSingle()
  const head = [m?.title ? `會議主題：${m.title}` : '', m?.context_keywords ? `關鍵字：${m.context_keywords}` : ''].filter(Boolean).join('\n')
  const fmtT = (iso: string) => new Date(iso).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' })
  const text = all.map(l => `[${fmtT(l.created_at)}] ${l.speaker_name || '發言者'}：${l.content.trim()}`).join('\n')

  // 分段：太長就先逐段整理，再合併
  const chunks: string[] = []
  let cur = ''
  for (const line of text.split('\n')) {
    if (cur.length + line.length + 1 > CHUNK && cur) { chunks.push(cur); cur = '' }
    cur += (cur ? '\n' : '') + line
  }
  if (cur) chunks.push(cur)

  try {
    let summary: MeetingSummary
    if (chunks.length === 1) {
      summary = parse(await ask(inst, `${OUT[lang].role}\n${RULES(lang)}\n${FORMAT}`, `${head}\n\n逐字稿：\n${chunks[0]}`))
    } else {
      const parts: MeetingSummary[] = []
      for (let i = 0; i < chunks.length; i++) {
        parts.push(parse(await ask(inst, `你是會議記錄整理助理。這是一場長會議的第 ${i + 1}/${chunks.length} 段逐字稿，請整理這一段。\n${RULES(lang)}\n${FORMAT}`, `${head}\n\n第 ${i + 1} 段逐字稿：\n${chunks[i]}`)))
      }
      summary = parse(await ask(inst,
        `${OUT[lang].role}以下是同一場會議各段的整理結果（JSON），請合併成一份完整、不重複的整理，overview 要涵蓋整場。\n${RULES(lang)}\n${FORMAT}`,
        `${head}\n\n各段整理：\n${parts.map((p, i) => `第 ${i + 1} 段：${JSON.stringify(p)}`).join('\n')}`))
    }
    const at = new Date().toISOString()
    if (lang === 'zh-TW') {
      await admin.from('meetings').update({ ai_summary: summary, ai_summary_at: at, ai_summary_lines: all.length, ai_summary_by: actor.id }).eq('id', meetingId)
    } else {
      const { data: cur } = await admin.from('meetings').select('ai_summaries').eq('id', meetingId).maybeSingle()
      const map = { ...((cur?.ai_summaries ?? {}) as Record<string, unknown>), [lang]: { summary, at, lines: all.length, by: actor.id } }
      await admin.from('meetings').update({ ai_summaries: map }).eq('id', meetingId)
    }
    return NextResponse.json({ lang, summary, at, lines: all.length, total: all.length })
  } catch (e) {
    console.warn('[meeting/summary] failed:', e)
    return NextResponse.json({ error: 'AI 整理失敗，請稍後再試' }, { status: 502 })
  }
}
