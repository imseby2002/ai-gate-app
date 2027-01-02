/**
 * POST /api/marketing/email-send
 * 批次寄送行銷 Email（Resend）
 *
 * 寄件人一律使用系統環境變數（RESEND_FROM_EMAIL / RESEND_FROM_NAME），
 * 不接受前端指定，避免客戶填錯網域被 Resend 退信。
 *
 * Body: {
 *   recipients: { email: string; group?: string; name?: string }[]
 *   groups: { [group: string]: { subject: string; body: string } }
 *   defaultSubject: string
 *   defaultBody: string
 * }
 */
import { NextRequest, NextResponse } from 'next/server'
import { Resend } from 'resend'
import { getCronOrUserAuth } from '@/lib/cron-auth'
import { EMAIL_SEND_COST, chargeUsage, precheckUsage } from '@/lib/marketing/billing'
import { getMarketingEntitlements } from '@/lib/marketing/entitlements'
import { createAdminClient } from '@/lib/supabase/admin'

export async function POST(req: NextRequest) {
  const user = await getCronOrUserAuth(req)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const {
    recipients = [],
    groups = {},
    defaultSubject = '行銷訊息',
    defaultBody = '',
    skipSent = false,
    skipGroup = '',
  } = body

  // 寄件人統一由系統環境變數決定，忽略前端傳入的值
  const fromEmail = process.env.RESEND_FROM_EMAIL ?? 'marketing@aigate.app'
  const fromName = process.env.RESEND_FROM_NAME ?? 'AI Gate 行銷'

  if (!process.env.RESEND_API_KEY) {
    return NextResponse.json({ error: '請設定環境變數 RESEND_API_KEY' }, { status: 500 })
  }
  const resend = new Resend(process.env.RESEND_API_KEY)
  if (recipients.length === 0) {
    return NextResponse.json({ error: '收件人清單為空' }, { status: 400 })
  }

  // cron 觸發（isCron=true）沒有真實使用者 session，是系統內部動作，不受方案／點數限制
  // （比照這支 route 既有設計：cron 只呼叫已驗證過的既有排程，不需要重複驗證特定使用者）。
  // 互動觸發才走方案 gate ＋ 點數扣款；admin/employee 依全站慣例不計費。
  if (!user.isCron) {
    const { plan, features } = await getMarketingEntitlements(null, user.id)
    if (!features.aiCallEmail && features.prospectMarketing === 'collectOnly') {
      return NextResponse.json({ error: '目前方案未開放 Email 行銷，請升級至 PRO 以上', plan }, { status: 403 })
    }
    // 依實際寄送量扣點：Resend 每封成本 × 方案倍率
    const insufficient = await precheckUsage(user.id, EMAIL_SEND_COST * (recipients as unknown[]).length)
    if (insufficient) return NextResponse.json(insufficient, { status: 402 })
  }

  const results: { email: string; group: string; ok: boolean; id?: string; error?: string }[] = []
  type Recipient = { email: string; group?: string; name?: string }
  // 同一批去重；skipSent 時略過 30 天內已寄成功（未失敗／退信）的地址
  const seen = new Set<string>()
  let list = (recipients as Recipient[]).filter(r => {
    const k = String(r.email ?? '').trim().toLowerCase()
    if (!k || seen.has(k)) return false
    seen.add(k); return true
  })
  let skipped = (recipients as Recipient[]).length - list.length
  // skipSent：略過任何已寄成功的；skipGroup：只略過已寄過「這一組」（例如追蹤信）的
  if ((skipSent || skipGroup) && !user.isCron) {
    const sent = await sentEmailSet(user.id, list.map(r => r.email), skipSent ? undefined : String(skipGroup))
    const before = list.length
    list = list.filter(r => !sent.has(r.email.trim().toLowerCase()))
    skipped += before - list.length
  }
  if (list.length === 0) return NextResponse.json({ total: 0, success: 0, skipped, results: [] })

  const rows = list.map(r => {
    const group = r.group ?? 'default'
    const tpl = groups[group] ?? groups['default']
    return { r, group, subject: (tpl?.subject || defaultSubject) as string, body: (tpl?.body || defaultBody) as string }
  })

  // 用 Resend 批次 API（每次最多 100 封、一次請求），避免逐封並發超過每秒 10 次的速率限制（429）
  const BATCH = 100
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH)
    try {
      const { data, error } = await resend.batch.send(chunk.map(x => ({
        from: `${fromName} <${fromEmail}>`,
        to: [x.r.email],
        subject: x.subject,
        html: x.body.replace(/\n/g, '<br>'),
        text: x.body,
        tags: [{ name: 'source', value: 'prospect_marketing' }],
      })), { batchValidation: 'permissive' as const })
      if (error) throw new Error(error.message)
      const failed = new Map((data?.errors ?? []).map(e => [e.index, e.message]))
      let okIdx = 0
      chunk.forEach((x, j) => {
        const msg = failed.get(j)
        if (msg) results.push({ email: x.r.email, group: x.group, ok: false, error: msg })
        else results.push({ email: x.r.email, group: x.group, ok: true, id: data?.data?.[okIdx++]?.id })
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      chunk.forEach(x => results.push({ email: x.r.email, group: x.group, ok: false, error: msg }))
    }
    if (i + BATCH < rows.length) await new Promise(res => setTimeout(res, 600))
  }

  // 寫入寄送紀錄，供「寄送追蹤」與 Resend webhook 回寫狀態
  if (!user.isCron) {
    try {
      const byEmail = new Map(rows.map(x => [x.r.email, x]))
      await createAdminClient().from('email_sends').insert(results.map(r => ({
        user_id: user.id,
        resend_id: r.id ?? null,
        email: r.email,
        name: byEmail.get(r.email)?.r.name ?? null,
        grp: r.group,
        subject: byEmail.get(r.email)?.subject ?? null,
        status: r.ok ? 'sent' : 'failed',
        error: r.ok ? null : (r.error ?? '').slice(0, 500),
      })))
    } catch { /* 紀錄失敗不影響寄送結果 */ }
  }

  const success = results.filter(r => r.ok).length
  if (success > 0 && !user.isCron) {
    await chargeUsage(user.id, EMAIL_SEND_COST * success, `[marketing] 行銷 Email 寄送 ${success} 封`)
  }
  return NextResponse.json({ total: results.length, success, skipped, results })
}

/** 30 天內已寄成功（未失敗／退信／檢舉／封鎖）的地址（小寫） */
async function sentEmailSet(userId: string, emails: string[], grp?: string): Promise<Set<string>> {
  const out = new Set<string>()
  if (emails.length === 0) return out
  const since = new Date(Date.now() - 30 * 86400_000).toISOString()
  const admin = createAdminClient()
  for (let i = 0; i < emails.length; i += 200) {
    let q = admin.from('email_sends').select('email')
      .eq('user_id', userId).gte('created_at', since)
      .not('status', 'in', '(failed,bounced,complained,suppressed)')
      .in('email', emails.slice(i, i + 200))
    if (grp) q = q.eq('grp', grp)
    const { data } = await q
    for (const r of data ?? []) out.add(String(r.email).trim().toLowerCase())
  }
  return out
}
