/**
 * 我方送出訊息（AI／真人）在原平台的 id 與 LINE quoteToken。
 * 收件匣「回覆／引用」我方說過的話時，用這裡的 id 讓客人在平台上看到被引用的原句。
 */
import { createAdminClient } from '@/lib/supabase/admin'

export interface SentRef { id?: string; quoteToken?: string }

/** 從各平台送訊 API 的回應取出第一則訊息的 id／quoteToken */
export function parseSentRef(platform: string, json: unknown): SentRef | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const j = json as any
  if (!j) return null
  if (platform === 'line' || platform === 'line-oa') {
    const m = j.sentMessages?.[0]
    return m ? { id: m.id ? String(m.id) : undefined, quoteToken: m.quoteToken ?? undefined } : null
  }
  if (platform === 'whatsapp' || platform === 'whatsapp-biz') {
    const id = j.messages?.[0]?.id
    return id ? { id: String(id) } : null
  }
  if (platform === 'telegram') {
    const id = j.result?.message_id
    return id ? { id: String(id) } : null
  }
  if (platform === 'messenger' || platform === 'instagram') {
    return j.message_id ? { id: String(j.message_id) } : null
  }
  return null
}

export async function recordSentRef(userId: string, platform: string, fromId: string, text: string, ref: SentRef | null | undefined): Promise<void> {
  if (!ref || (!ref.id && !ref.quoteToken) || !text.trim()) return
  try {
    await createAdminClient().from('cs_sent_refs').insert({
      user_id: userId, platform, from_id: fromId, text,
      platform_msg_id: ref.id ?? null, quote_token: ref.quoteToken ?? null,
    })
  } catch { /* 記錄失敗不影響送訊 */ }
}
