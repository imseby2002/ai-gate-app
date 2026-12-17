// 社群開發每日目標清單（前後端共用常數）
export const OUTREACH_CHANNELS = ['line', 'facebook', 'instagram'] as const
export type OutreachChannel = (typeof OUTREACH_CHANNELS)[number]
export const OUTREACH_STATUSES = ['todo', 'opened', 'added', 'accepted', 'messaged', 'replied', 'skipped'] as const
export type OutreachStatus = (typeof OUTREACH_STATUSES)[number]
export const OUTREACH_QUOTA_OPTIONS = [3, 5, 10, 15, 20] as const
export const OUTREACH_DEFAULT_QUOTA = 5

/** 依優先順序（LINE → FB → IG）挑出店家可開發的社群連結 */
export function pickChannel(raw: Record<string, unknown> | null | undefined): { channel: OutreachChannel; url: string } | null {
  for (const ch of OUTREACH_CHANNELS) {
    const v = raw?.[ch]
    if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) return { channel: ch, url: v.trim().replace(/^http:\/\//i, 'https://') }
  }
  return null
}
