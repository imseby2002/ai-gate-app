// 會議 AI 整理分享連結：token 產生／雜湊、依語言讀取整理結果
import { createHash, randomBytes } from 'crypto'
import type { createAdminClient } from '@/lib/supabase/admin'
import type { MeetingSummary, SummaryLang } from '@/app/api/meeting/summary/route'

type Admin = ReturnType<typeof createAdminClient>

export const newShareToken = () => randomBytes(24).toString('base64url')
export const hashShareToken = (t: string) => createHash('sha256').update(`meeting-summary-share:${t}`).digest('hex')

export async function loadSummary(admin: Admin, meetingId: string, lang: SummaryLang) {
  const { data: m } = await admin.from('meetings')
    .select('title, room_code, created_at, ai_summary, ai_summary_at, ai_summary_lines, ai_summaries').eq('id', meetingId).maybeSingle()
  if (!m) return null
  const e = lang === 'zh-TW'
    ? { summary: m.ai_summary as MeetingSummary | null, at: m.ai_summary_at as string | null, lines: (m.ai_summary_lines as number | null) ?? 0 }
    : ((m.ai_summaries ?? {}) as Record<string, { summary?: MeetingSummary; at?: string; lines?: number }>)[lang] ?? null
  return { title: (m.title as string) || (m.room_code as string), meetingAt: m.created_at as string, summary: e?.summary ?? null, at: e?.at ?? null, lines: e?.lines ?? 0 }
}

export const isShareActive = (s: { revoked_at: string | null; expires_at: string | null } | null) =>
  !!s && !s.revoked_at && (!s.expires_at || new Date(s.expires_at).getTime() > Date.now())
