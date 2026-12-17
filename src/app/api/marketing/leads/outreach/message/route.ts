/**
 * POST /api/marketing/leads/outreach/message { id, offer?, language }
 * 依「公司資料」（品牌、產品、賣點、客群）＋本次推廣重點（選填）＋店家資料，先依對方產業挑 1～2 項相關產品，再產生 3 種角度的開場訊息
 * （痛點／優惠／好奇），由使用者挑一則自己貼上送出；依實際用量扣點
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { generateSimple } from '@/lib/ai/proxy-fallback'
import { chargeUsage, precheckUsage } from '@/lib/marketing/billing'
import { currentDataOwner, loadCompanyProfile } from '@/lib/company/profile'

export const maxDuration = 120

/** 取出 ===V1===…===END=== 三段訊息本文；排除模型的工具／系統字樣與太短的內容 */
function extractVariants(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/===V\d===\s*([\s\S]*?)\s*(?====V\d===|===END===)/g)) {
    const body = m[1].trim()
    if (body.length >= 30 && !/NO[-_ ]?TOOL|<\/?tool|```|===/i.test(body)) out.push(body)
  }
  return out.slice(0, 3)
}

/** 取出 ===PICK=== 行：AI 依對方產業挑選的產品名稱（只保留確實在產品清單內的） */
function extractPicked(text: string, names: string[]): string[] {
  const m = text.match(/===PICK===\s*([\s\S]*?)\s*(?====V\d===|===END===)/)
  if (!m) return []
  return names.filter(n => m[1].includes(n)).slice(0, 2)
}

async function companyContext(): Promise<{ text: string; productNames: string[] }> {
  try {
    const c = await currentDataOwner()
    if (!c) return { text: '', productNames: [] }
    const p = await loadCompanyProfile(c.admin, c.ownerId)
    const list = (p.productList ?? []).slice(0, 15)
    const products = list
      .map(x => `- ${x.name}${x.price ? `（${x.price}）` : ''}${x.slogan ? `：${x.slogan}` : ''}${x.description ? `｜${x.description.slice(0, 220)}` : ''}`)
      .join('\n')
    const text = [
      p.companyName && `公司名稱：${p.companyName}`,
      p.industry && `產業：${p.industry}`,
      p.products && `主要產品／服務：${p.products}`,
      products && `產品清單：\n${products}`,
      p.targetAudience && `目標客群：${p.targetAudience}`,
      p.competitiveAdvantage && `賣點／優勢：${p.competitiveAdvantage}`,
      p.description && `品牌故事：${p.description.slice(0, 400)}`,
      p.brandTone && `品牌語氣：${p.brandTone}`,
    ].filter(Boolean).join('\n')
    return { text, productNames: list.map(x => x.name).filter(Boolean) }
  } catch {
    return { text: '', productNames: [] }
  }
}

const LANG_NAME: Record<string, string> = { 'zh-TW': '繁體中文', en: 'English', vi: 'Tiếng Việt' }
const CHANNEL_NAME: Record<string, string> = { line: 'LINE', facebook: 'Facebook Messenger', instagram: 'Instagram 私訊' }

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json().catch(() => ({})) as { id?: string; offer?: string; language?: string }
  const offer = String(body.offer ?? '').trim().slice(0, 1000)
  const lang = LANG_NAME[body.language ?? ''] ?? LANG_NAME['zh-TW']

  const admin = createAdminClient()
  const { data: item } = await admin.from('lead_outreach')
    .select('id, channel, org:prospect_orgs(name, address, ai_category, raw)')
    .eq('id', body.id ?? '').eq('user_id', user.id).maybeSingle()
  if (!item) return NextResponse.json({ error: '找不到此項目' }, { status: 404 })

  const { text: company, productNames } = await companyContext()
  if (!company && !offer) {
    return NextResponse.json({ error: '尚未設定公司資料，請到「公司資料」填寫產品與賣點，或在上方填寫本次推廣重點', needsCompany: true }, { status: 400 })
  }

  const blocked = await precheckUsage(user.id, 0.02)
  if (blocked) return NextResponse.json(blocked, { status: 402 })

  const org = (Array.isArray(item.org) ? item.org[0] : item.org) as {
    name?: string; address?: string; ai_category?: string
    raw?: { rawCategory?: string; rating?: number; reviews?: number; reviews_count?: number; website?: string }
  } | null
  const reviews = org?.raw?.reviews ?? org?.raw?.reviews_count
  try {
    const r = await generateSimple('content', {
      system: `你是頂尖的 B2B 業務開發文案寫手，只負責寫訊息，不使用任何工具、不提問、不解釋。`,
      prompt: `請用${lang}寫 3 則透過 ${CHANNEL_NAME[item.channel] ?? item.channel} 傳給這家店老闆的「第一則私訊」，三則角度不同。

【對方店家】
名稱：${org?.name ?? ''}
類別：${org?.raw?.rawCategory || org?.ai_category || ''}
地區：${org?.address ?? ''}
${org?.raw?.rating ? `Google 評分：${org.raw.rating}${reviews ? `（${reviews} 則評論）` : ''}` : ''}

【我們公司】
${company || '（未設定）'}
${offer ? `\n【這次要主推的重點／優惠】\n${offer}` : ''}

【第一步：依對方產業挑產品】
${productNames.length > 1 ? `先判斷「${org?.raw?.rawCategory || org?.ai_category || '這家店'}」這類店家日常營運最常遇到的問題，再從我們的產品清單中挑出最能解決它的 1～2 項（名稱必須與清單完全相同）。三則訊息只能講這 1～2 項，其他產品、公司全部模組一律不提。${offer ? '若上面有「這次要主推的重點」，以它為優先。' : ''}` : '只講與對方店家最相關的一個好處。'}
痛點必須是這個產業真實常見的營運情境（例如旅宿業：多平台房況手動改、怕超賣、深夜詢問沒人回），用老闆的日常語言描述，不要用我們的功能名稱。

【三則的角度】
V1 痛點型：點出這類店家最常見、最花錢或最累的一個具體問題，再說我們怎麼解決
V2 好處型：直接給一個看得見的好處或零風險誘因（免費試用、免費健檢、先看示範等；只能用上面資料提到的優惠，沒有就用「先免費看示範」）
V3 好奇型：用一個關於對方店的觀察（評分、類別、地區）開場，引起想回覆的好奇

【寫法規則】
- 每則 2～4 句、總長 60～140 字，像老闆對老闆的一對一私訊，口語自然
- 第一句就要跟「對方」有關或給對方好處，不要先自我介紹公司
- 要具體：用數字、情境或結果說明，不要空泛形容詞（優質、專業、一站式）
- 結尾用一個「很好回答」的問題（例如：方便傳 30 秒示範給您看嗎？），不要問「有興趣嗎」
- 不捏造數據、案例或優惠；資料沒有的就不寫
- 不加連結、hashtag、emoji 最多 1 個，不留 [ ] 這類待填空格

只輸出下面格式：
===PICK===
（挑選的產品名稱，用「、」分隔）
===V1===
（訊息）
===V2===
（訊息）
===V3===
（訊息）
===END===`,
      maxOutputTokens: 1200,
      temperature: 0.8,
    }, { feature: 'marketing', timeoutMs: 45000, validate: t => extractVariants(t).length >= 2 })
    await chargeUsage(user.id, r.costUsd, '社群開發：AI 開場訊息')
    const variants = extractVariants(r.text)
    if (variants.length === 0) throw new Error('AI 回覆內容不完整，請再按一次')
    const picked = extractPicked(r.text, productNames)
    await admin.from('lead_outreach').update({ message: variants[0], updated_at: new Date().toISOString() }).eq('id', item.id)
    return NextResponse.json({ message: variants[0], variants, picked, usedCompany: !!company })
  } catch (e) {
    return NextResponse.json({ error: `產生訊息失敗：${e instanceof Error ? e.message : String(e)}` }, { status: 500 })
  }
}
