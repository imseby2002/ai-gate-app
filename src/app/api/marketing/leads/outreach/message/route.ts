/**
 * POST /api/marketing/leads/outreach/message { id, offer, language }
 * 依店家資料與使用者的產品介紹產生一則加好友後的開場訊息（只產生文字，由使用者自己貼上送出），依實際用量扣點
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { generateSimple } from '@/lib/ai/proxy-fallback'
import { chargeUsage, precheckUsage } from '@/lib/marketing/billing'

export const maxDuration = 120

/** 取出 ===MSG=== 與 ===END=== 之間的訊息本文；排除模型的工具／系統字樣 */
function extractMessage(text: string): string {
  const m = text.match(/===MSG===\s*([\s\S]*?)\s*===END===/)
  const body = (m?.[1] ?? '').trim()
  return /NO[-_ ]?TOOL|<\/?tool|```/i.test(body) ? '' : body
}

const LANG_NAME: Record<string, string> = { 'zh-TW': '繁體中文', en: 'English', vi: 'Tiếng Việt' }
const CHANNEL_NAME: Record<string, string> = { line: 'LINE', facebook: 'Facebook Messenger', instagram: 'Instagram 私訊' }

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json().catch(() => ({})) as { id?: string; offer?: string; language?: string }
  const offer = String(body.offer ?? '').trim().slice(0, 1000)
  if (!offer) return NextResponse.json({ error: '請先填寫你要介紹的產品或服務' }, { status: 400 })
  const lang = LANG_NAME[body.language ?? ''] ?? LANG_NAME['zh-TW']

  const admin = createAdminClient()
  const { data: item } = await admin.from('lead_outreach')
    .select('id, channel, org:prospect_orgs(name, address, ai_category, raw)')
    .eq('id', body.id ?? '').eq('user_id', user.id).maybeSingle()
  if (!item) return NextResponse.json({ error: '找不到此項目' }, { status: 404 })

  const blocked = await precheckUsage(user.id, 0.01)
  if (blocked) return NextResponse.json(blocked, { status: 402 })

  const org = (Array.isArray(item.org) ? item.org[0] : item.org) as { name?: string; address?: string; ai_category?: string; raw?: { rawCategory?: string; rating?: number } } | null
  try {
    const r = await generateSimple('content', {
      system: `你是業務開發助理，只負責寫一則訊息，不使用任何工具、不提問、不解釋。`,
      prompt: `請用${lang}寫一則透過 ${CHANNEL_NAME[item.channel] ?? item.channel} 傳給這家店的第一則訊息。

【店家】
名稱：${org?.name ?? ''}
類別：${org?.raw?.rawCategory || org?.ai_category || ''}
地址：${org?.address ?? ''}
${org?.raw?.rating ? `Google 評分：${org.raw.rating}` : ''}

【我們的產品／服務】
${offer}

【寫法】
- 3～5 句、口語、有禮貌，像真人一對一寫的，不要群發廣告腔
- 開頭先打招呼並提到對方店名或特色
- 用一句話說明我們能幫上對方什麼（依上面的產品／服務）
- 結尾用一個簡單問題邀請回覆
- 不誇大、不保證效果、不加連結、不加 hashtag、不要署名欄位或 [ ] 這類待填空格

只輸出下面格式，訊息本文放在兩個標記之間：
===MSG===
（訊息本文）
===END===`,
      maxOutputTokens: 800,
      temperature: 0.7,
    }, { feature: 'marketing', timeoutMs: 45000, validate: t => extractMessage(t).length >= 30 })
    await chargeUsage(user.id, r.costUsd, '社群開發：AI 開場訊息')
    const message = extractMessage(r.text)
    if (message.length < 30) throw new Error('AI 回覆內容不完整，請再按一次')
    await admin.from('lead_outreach').update({ message, updated_at: new Date().toISOString() }).eq('id', item.id)
    return NextResponse.json({ message })
  } catch (e) {
    return NextResponse.json({ error: `產生訊息失敗：${e instanceof Error ? e.message : String(e)}` }, { status: 500 })
  }
}
