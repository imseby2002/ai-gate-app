import { NextRequest, NextResponse } from 'next/server'
import { generateText } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createChainModel, subscriptionFirstChain, type Attempt } from '@/lib/ai/proxy-fallback'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveMeetingActor } from '@/lib/meeting/access'
import { trackAiUsage } from '@/lib/ai/universal-tracker'

export const maxDuration = 30

type Inst = { model: Parameters<typeof generateText>[0]['model']; modelId: string; channel: string }

function getModel(): Inst | null {
  if (process.env.CLI_PROXY_API_URL || process.env.NEXT_PUBLIC_CLI_PROXY_API_URL
    || (process.env.FREE_LLM_API_KEY && (process.env.FREE_LLM_URL || process.env.NEXT_PUBLIC_FREE_LLM_URL))
    || process.env.DEEPSEEK_API_KEY?.trim() || process.env.OPENROUTER_API_KEY
    || process.env.GOOGLE_AI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY) {
    const inst: Inst = { model: null as unknown as Inst['model'], modelId: 'deepseek-chat', channel: 'deepseek' }
    inst.model = createChainModel([
      ...subscriptionFirstChain('deepseek', 'deepseek-chat'),
      { via: 'openrouter', model: 'deepseek/deepseek-chat' },
      { via: 'direct', provider: 'google', model: 'gemini-2.5-flash' },
    ], (a: Attempt) => {
      if (a.via === 'cli-proxy') { inst.modelId = `cliproxy:${a.model}`; inst.channel = 'cliproxy' }
      else if (a.via === 'free-llm') { inst.modelId = `freellm:${a.model}`; inst.channel = 'freellm' }
      else if (a.via === 'openrouter') { inst.modelId = a.model; inst.channel = 'openrouter' }
      else if (a.via === 'direct') { inst.modelId = a.model; inst.channel = a.provider === 'google' ? 'google' : 'deepseek' }
    })
    return inst
  }
  if (process.env.OPENAI_API_KEY) {
    return { model: createOpenAI({ apiKey: process.env.OPENAI_API_KEY })('gpt-4o-mini'), modelId: 'gpt-4o-mini', channel: 'openai' }
  }
  return null
}

const SYSTEM = `你是會議語音辨識的校對員。輸入是一句語音轉文字結果，以及前文與會議關鍵字。
規則：
1. 只修正語音辨識錯誤：同音／近音錯字（例如「變人」應為「辨認」）、斷詞錯誤、明顯漏字；依前後文判斷。
2. 中文一律輸出台灣繁體中文與台灣用語的標點；越南文、英文保持原語言，只修正拼字與聲調錯誤。
3. 不可改寫語意、不可增刪內容、不可潤飾、不可翻譯、不可加任何說明。
4. 不確定就保留原文。
只輸出校正後的那一句。`

// POST /api/meeting/correct  { meetingId, lineId } → 校正單句並更新逐字稿
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const meetingId = String(body?.meetingId ?? '')
  const lineId = String(body?.lineId ?? '')
  const actor = await resolveMeetingActor(req, meetingId)
  if (!actor || actor.viewer) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const admin = createAdminClient()
  const { data: line } = await admin.from('meeting_lines')
    .select('id, meeting_id, content, created_at').eq('id', lineId).eq('meeting_id', meetingId).maybeSingle()
  if (!line?.content) return NextResponse.json({ error: 'not found' }, { status: 404 })

  const inst = getModel()
  if (!inst) return NextResponse.json({ content: line.content, changed: false })

  const [{ data: prev }, { data: m }] = await Promise.all([
    admin.from('meeting_lines').select('content').eq('meeting_id', meetingId)
      .lt('created_at', line.created_at).order('created_at', { ascending: false }).limit(6),
    admin.from('meetings').select('title, context_keywords').eq('id', meetingId).maybeSingle(),
  ])
  const history = (prev ?? []).map(p => p.content).reverse().join('\n')
  const prompt = [
    m?.title ? `會議主題：${m.title}` : '',
    m?.context_keywords ? `關鍵字：${m.context_keywords}` : '',
    history ? `前文：\n${history}` : '',
    `待校正：${line.content}`,
  ].filter(Boolean).join('\n\n')

  try {
    const res = await generateText({ model: inst.model, system: SYSTEM, prompt, maxOutputTokens: 600 })
    const usage = (res as unknown as { usage?: { inputTokens?: number; outputTokens?: number } }).usage ?? {}
    if (usage.inputTokens || usage.outputTokens) {
      void trackAiUsage({ feature: 'meeting', modelId: inst.modelId, inputTokens: Number(usage.inputTokens ?? 0), outputTokens: Number(usage.outputTokens ?? 0), sourceChannel: inst.channel as never })
    }
    let fixed = res.text.trim().replace(/^待校正[:：]\s*/, '').replace(/^["「]|["」]$/g, '').trim()
    // 防呆：結果過長或過短（模型自行改寫／加說明）就不採用
    const len = line.content.length
    if (!fixed || fixed.length > len * 1.6 + 10 || fixed.length < len * 0.5) fixed = line.content
    if (fixed === line.content) return NextResponse.json({ content: line.content, changed: false })
    await admin.from('meeting_lines').update({ content: fixed }).eq('id', line.id)
    return NextResponse.json({ content: fixed, changed: true })
  } catch (e) {
    console.warn('[meeting/correct] failed:', e)
    return NextResponse.json({ content: line.content, changed: false })
  }
}
