// 會議 AI 整理分享頁（免登入；只顯示整理，不含逐字稿）
import type { Metadata } from 'next'
import { createAdminClient } from '@/lib/supabase/admin'
import { hashShareToken, loadSummary, isShareActive } from '@/lib/meeting/summary-share'
import { SharedSummaryView } from '@/components/meeting/MeetingSummary'
import type { SummaryLang } from '@/app/api/meeting/summary/route'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = { title: 'AI 會議整理', robots: { index: false, follow: false } }

export default async function SharedMeetingSummaryPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const admin = createAdminClient()
  const { data: share } = await admin.from('meeting_summary_shares')
    .select('id, meeting_id, lang, expires_at, revoked_at, views').eq('token_hash', hashShareToken(token)).maybeSingle()
  const ok = isShareActive(share) && share
  const data = ok ? await loadSummary(admin, share.meeting_id, share.lang as SummaryLang) : null
  if (!ok || !data?.summary) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 text-center text-sm text-gray-500">
        連結已失效或已停用。Liên kết đã hết hạn hoặc bị vô hiệu. This link has expired or been disabled.
      </div>
    )
  }
  await admin.from('meeting_summary_shares').update({ views: (share.views ?? 0) + 1, last_viewed_at: new Date().toISOString() }).eq('id', share.id)
  return (
    <div className="min-h-screen bg-gray-50 dark:bg-background py-6 px-4">
      <div className="max-w-3xl mx-auto">
        <SharedSummaryView summary={data.summary} lang={share.lang as SummaryLang} title={data.title} meetingAt={data.meetingAt} at={data.at} lines={data.lines} />
      </div>
    </div>
  )
}
