import { Resend } from 'resend'
import type { SupabaseClient } from '@supabase/supabase-js'

// 同房型同一晚訂單數超過房數＝重複售（超賣）。偵測受影響房型的衝突，對「最新建立」的那筆
// 寄一封警示信給房主，並在 booking_notifications 記一筆 type='conflict'（已通知過的不再重寄）。
// 絕不自動刪訂單，只通知人員處理。

interface Bk {
  id: string; property_id: string; check_in: string; check_out: string
  guest_name: string | null; platform: string; status: string
  created_at: string; ical_missing_since: string | null
}

function overlaps(a: Bk, b: Bk) { return a.check_in < b.check_out && b.check_in < a.check_out }

// 疑似已取消（iCal/對帳標記且持續 ≥ 60 分）不計入衝突，避免誤報
function suspectedCancelled(b: Bk) {
  return !!b.ical_missing_since && b.status !== 'cancelled' &&
    (Date.now() - new Date(b.ical_missing_since).getTime()) >= 60 * 60 * 1000
}

export async function detectAndAlertConflicts(
  admin: SupabaseClient, userId: string, propertyIds: string[],
): Promise<{ alerted: number }> {
  const ids = [...new Set(propertyIds.filter(Boolean))]
  if (ids.length === 0) return { alerted: 0 }

  const { data: props } = await admin.from('properties')
    .select('id, name, room_count').eq('user_id', userId).in('id', ids)
  const roomCount = new Map<string, number>((props ?? []).map(p => [p.id as string, (p.room_count as number) ?? 1]))
  const nameOf = new Map<string, string>((props ?? []).map(p => [p.id as string, p.name as string]))

  const today = new Date().toISOString().slice(0, 10)
  const { data: bksRaw } = await admin.from('bookings')
    .select('id, property_id, check_in, check_out, guest_name, platform, status, created_at, ical_missing_since')
    .eq('user_id', userId).in('property_id', ids)
    .in('status', ['pending', 'confirmed']).gte('check_out', today)
  const bks = (bksRaw ?? []).filter(b => !suspectedCancelled(b as Bk)) as Bk[]
  if (bks.length === 0) return { alerted: 0 }

  const byProp = new Map<string, Bk[]>()
  for (const b of bks) {
    const arr = byProp.get(b.property_id)
    if (arr) arr.push(b); else byProp.set(b.property_id, [b])
  }

  // 對每個衝突群組，挑「最新建立」的那筆當作要通知的超賣訂單
  const toAlert: { newest: Bk; other: Bk }[] = []
  const seen = new Set<string>()
  for (const [pid, list] of byProp) {
    const rc = roomCount.get(pid) ?? 1
    for (const b of list) {
      const group = list.filter(o => o.id === b.id || overlaps(b, o))
      if (group.length <= rc) continue
      const newest = group.reduce((a, c) => (a.created_at >= c.created_at ? a : c))
      if (seen.has(newest.id)) continue
      seen.add(newest.id)
      const other = group.filter(x => x.id !== newest.id).reduce((a, c) => (a.created_at >= c.created_at ? a : c))
      toAlert.push({ newest, other })
    }
  }
  if (toAlert.length === 0) return { alerted: 0 }

  // 去重：已通知過（booking_notifications type='conflict'）的不再寄
  const alertIds = toAlert.map(x => x.newest.id)
  const { data: already } = await admin.from('booking_notifications')
    .select('booking_id').eq('user_id', userId).eq('type', 'conflict').in('booking_id', alertIds)
  const done = new Set((already ?? []).map(r => r.booking_id as string))
  const fresh = toAlert.filter(x => !done.has(x.newest.id))
  if (fresh.length === 0) return { alerted: 0 }

  const { data: profile } = await admin.from('bnb_profiles')
    .select('name, email').eq('user_id', userId).maybeSingle()
  const to = profile?.email
  const bnbName = profile?.name ?? '民宿'

  let status = 'sent'
  let errorMsg: string | undefined
  if (to && process.env.RESEND_API_KEY) {
    const rows = fresh.map(({ newest, other }) => `
      <tr>
        <td style="padding:6px 12px;border-bottom:1px solid #eee">${nameOf.get(newest.property_id) ?? ''}</td>
        <td style="padding:6px 12px;border-bottom:1px solid #eee">${newest.check_in} ~ ${newest.check_out}</td>
        <td style="padding:6px 12px;border-bottom:1px solid #eee">${newest.platform}／${newest.guest_name ?? ''}（新）</td>
        <td style="padding:6px 12px;border-bottom:1px solid #eee">${other.platform}／${other.guest_name ?? ''}</td>
      </tr>`).join('')
    const html = `
      <p>偵測到 <strong>${bnbName}</strong> 有 <strong style="color:#dc2626">${fresh.length}</strong> 筆房型重複（同房同晚超賣），請盡快處理：</p>
      <table style="border-collapse:collapse;width:100%;max-width:640px">
        <tr style="background:#f8fafc">
          <th style="padding:6px 12px;text-align:left">房型</th>
          <th style="padding:6px 12px;text-align:left">日期</th>
          <th style="padding:6px 12px;text-align:left">較新訂單</th>
          <th style="padding:6px 12px;text-align:left">既有訂單</th>
        </tr>
        ${rows}
      </table>
      <p style="color:#6b7280;font-size:13px">系統不會自動刪除，請至日曆（紅底「重複」）人工確認與移房／取消。</p>`
    try {
      const resend = new Resend(process.env.RESEND_API_KEY)
      await resend.emails.send({
        from: `${bnbName} <${process.env.RESEND_FROM_EMAIL ?? 'onboarding@resend.dev'}>`,
        to, subject: `⚠️【房型重複】${bnbName} 有 ${fresh.length} 筆超賣，請處理`, html,
      })
    } catch (e) { status = 'failed'; errorMsg = e instanceof Error ? e.message : String(e) }
  } else {
    status = 'failed'; errorMsg = to ? 'RESEND_API_KEY 未設定' : '房主未設定 Email'
  }

  // 記錄（含寄信失敗），避免重複通知；寄信失敗時仍記錄，日曆標註仍可見
  await admin.from('booking_notifications').insert(
    fresh.map(x => ({ user_id: userId, booking_id: x.newest.id, type: 'conflict', sent_to: to ?? null, status, error_msg: errorMsg })),
  )
  return { alerted: fresh.length }
}
