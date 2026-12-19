// 社群開發每日目標清單（前後端共用常數）
export const OUTREACH_CHANNELS = ['line', 'facebook', 'instagram'] as const
export type OutreachChannel = (typeof OUTREACH_CHANNELS)[number]
export const OUTREACH_STATUSES = ['todo', 'opened', 'added', 'accepted', 'messaged', 'replied', 'skipped'] as const
export type OutreachStatus = (typeof OUTREACH_STATUSES)[number]
export const OUTREACH_QUOTA_OPTIONS = [3, 5, 10, 15, 20] as const
export const OUTREACH_DEFAULT_QUOTA = 5

const CHANNEL_RE: Record<OutreachChannel, RegExp> = {
  line: /line\.me|lin\.ee/i,
  facebook: /facebook\.com|fb\.com|fb\.me/i,
  instagram: /instagram\.com/i,
}

/** 依優先順序（LINE → FB → IG）挑出店家可開發的社群連結；也會看官網欄位（很多店家把 FB 粉專當官網） */
export function pickChannel(raw: Record<string, unknown> | null | undefined): { channel: OutreachChannel; url: string } | null {
  const urls = [raw?.line, raw?.facebook, raw?.instagram, raw?.website]
    .filter((v): v is string => typeof v === 'string' && /^https?:\/\//i.test(v.trim()))
    .map(v => v.trim().replace(/^http:\/\//i, 'https://'))
  for (const ch of OUTREACH_CHANNELS) {
    const url = urls.find(u => CHANNEL_RE[ch].test(u))
    if (url) return { channel: ch, url }
  }
  return null
}
