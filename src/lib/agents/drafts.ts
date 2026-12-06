// Agent「內容草稿」模式：真人給一句具體需求，依目前公司的品牌檔與公司知識庫「一次」產出多份內容草稿，
// 存入行銷中心內容庫（狀態：待審核），由真人審核後再發佈。不規劃、不多輪執行，費用約等於一次產出。
import { chainText } from '@/lib/ai/proxy-fallback'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCompanyContextMd } from '@/lib/company/profile'
import { brandBlock } from '@/lib/mkt/generate'

type Admin = ReturnType<typeof createAdminClient>

export const DRAFT_CHANNELS = ['fb', 'ig', 'line', 'tiktok', 'zalo'] as const
const CHANNEL_LABEL: Record<string, string> = {
  fb: 'Facebook 貼文', ig: 'Instagram 貼文', line: 'LINE 官方帳號訊息', tiktok: 'TikTok／Shorts 短影音說明', zalo: 'Zalo 貼文',
}
export const DRAFT_REVIEW_NOTE = 'AI Agent 內容草稿'
const MAX_ITEMS = 10

export interface DraftItem { topic: string; outputs: Record<string, unknown> }

export async function generateContentDrafts(
  admin: Admin, ownerId: string, request: string, channels: string[],
): Promise<{ items: DraftItem[]; model: string; costUsd: number }> {
  const [{ data: brand }, companyMd] = await Promise.all([
    admin.from('mkt_brand').select('*').eq('owner_id', ownerId).maybeSingle(),
    getCompanyContextMd(admin, ownerId),
  ])
  const chList = channels.filter(c => CHANNEL_LABEL[c])

  const system = `你是品牌行銷內容總監，依老闆的具體需求一次產出可直接使用的內容草稿。
品牌守則（語氣與賣點必須一致；禁用詞絕對不可出現）：
${brandBlock(brand as Record<string, unknown> | null)}

公司知識庫：
${companyMd.slice(0, 6000) || '（尚未建立）'}

規則：
1. 只能使用上面品牌守則與公司知識庫裡的事實。不可編造數字、價格、客戶名稱、使用心得、合作對象、地點或功能。
2. 需要但資料裡沒有的資訊，用【請填：說明】佔位，例如【請填：免費試用網址】，不要自己猜。
3. 依需求決定份數（最多 ${MAX_ITEMS} 份）；每份聚焦一個主題，彼此不重複。
4. 文案具體、有明確行動呼籲（CTA）；hashtags 5–8 個。
5. video_script 是可直接拍攝或錄螢幕的腳本：逐段寫「秒數｜畫面／要錄的操作｜字幕或旁白」，前 3 秒要有 Hook。
6. 只輸出 JSON，不要 markdown 圍欄或其他文字；字串內不可出現未跳脫的雙引號（改用「」）。`

  const chShape = chList.map(c => `"${c}": { "copy": "${CHANNEL_LABEL[c]}文案", "hashtags": ["..."] }`).join(', ')
  const shape = `{ "items": [ { "topic": "這份草稿的主題", "video_script": "短影音腳本（不需要影片時給空字串）"${chShape ? `, ${chShape}` : ''} } ] }`

  const user = `需求：${request}
${chList.length ? `每份都要產出的平台：${chList.map(c => CHANNEL_LABEL[c]).join('、')}` : '未指定平台：只產出主題與短影音腳本'}

請依下列 JSON 結構輸出：
${shape}`

  const res = await chainText('content', {
    system,
    maxOutputTokens: 12000,
    messages: [{ role: 'user', content: user }],
  }, { feature: 'marketing', timeoutMs: 180000 })

  const items = parseItems(res.text, chList)
  if (!items.length) throw new Error('草稿產出格式錯誤，請稍後再試或把需求寫得更具體')
  return { items, model: res.usedModel, costUsd: res.costUsd }
}

function parseItems(text: string, channels: string[]): DraftItem[] {
  let t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const start = t.indexOf('{'); const end = t.lastIndexOf('}')
  if (start >= 0 && end > start) t = t.slice(start, end + 1)
  let parsed: { items?: unknown }
  try { parsed = JSON.parse(t) } catch { return [] }
  if (!Array.isArray(parsed.items)) return []
  return parsed.items.slice(0, MAX_ITEMS).flatMap((raw): DraftItem[] => {
    const it = (raw ?? {}) as Record<string, unknown>
    const topic = String(it.topic ?? '').trim()
    if (!topic) return []
    // 與行銷中心內容庫（mkt_content.outputs）相同結構，才能在「一鍵產出」分頁審核、編輯
    const outputs: Record<string, unknown> = {}
    if (String(it.video_script ?? '').trim()) outputs.video_script = String(it.video_script)
    for (const c of channels) {
      const ch = (it[c] ?? {}) as { copy?: unknown; hashtags?: unknown }
      if (!ch.copy) continue
      outputs[c] = {
        copy: String(ch.copy),
        hashtags: Array.isArray(ch.hashtags) ? ch.hashtags.map(String) : [],
      }
    }
    return [{ topic: topic.slice(0, 200), outputs }]
  })
}
