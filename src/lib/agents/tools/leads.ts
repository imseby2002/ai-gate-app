// Agent 名單開發工具：沿用行銷中心「名單蒐集」（Google 地圖店家＋官網 Email，Outscraper）與 Resend 寄信。
//   collect_prospect_leads  送出名單蒐集（付費，每次先經真人核准）
//   check_prospect_leads    查詢蒐集進度，完成的寫入名單主檔
//   list_prospect_leads     列出還沒聯絡過、有 Email 的名單
//   send_prospect_emails    寄開發信（每批先經真人核准；每天上限；附退訂說明；回信寄到使用者自己的信箱）
// 社群（LINE／FB／IG）私訊不由 Agent 發送：依既有規則，加好友、傳訊都由使用者自己在「社群開發」清單操作。
import { Resend } from 'resend'
import { createAdminClient } from '@/lib/supabase/admin'
import { EMAIL_SEND_COST, chargeUsage, precheckUsage } from '@/lib/marketing/billing'
import { LEAD_COUNT_OPTIONS, LEAD_RECORD_COST, splitKeywords } from '@/lib/marketing/leads'
import { createLeadJob, processLeadJob } from '@/lib/marketing/lead-jobs'
import type { AgentToolDef } from '../types'

const DAILY_EMAIL_LIMIT = 20
const MAX_EMAILS_PER_BATCH = 10
const MAX_LIST = 30
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

interface CollectInput { keywords: string; location?: string; count?: number }

export const collectProspectLeadsTool: AgentToolDef = {
  id: 'collect_prospect_leads',
  description:
    '從 Google 地圖蒐集潛在客戶店家名單（名稱、地址、電話、官網、從官網找到的 Email 與社群連結），寫入行銷中心名單主檔。' +
    '付費（每筆約 0.006 美元），每次先送真人核准。keywords 用逗號分隔，最多 5 個，例如「民宿,背包客棧」；location 例如「宜蘭縣」。' +
    '送出後約數分鐘到數十分鐘完成，之後用 check_prospect_leads 查詢。',
  inputSchema: {
    type: 'object',
    properties: {
      keywords: { type: 'string', description: '搜尋關鍵字，逗號分隔' },
      location: { type: 'string', description: '地區，例如「花蓮縣」' },
      count: { type: 'number', enum: [...LEAD_COUNT_OPTIONS], description: '每個關鍵字筆數，建議 20 或 60' },
    },
    required: ['keywords'],
  },
  async requiresApproval() { return true },
  approvalSummary(rawInput) {
    const input = rawInput as unknown as CollectInput
    const kws = splitKeywords(String(input.keywords ?? ''))
    const count = (LEAD_COUNT_OPTIONS as readonly number[]).includes(Number(input.count)) ? Number(input.count) : 20
    return `🔎 名單蒐集\n關鍵字：${kws.join('、')}\n地區：${input.location || '（未指定）'}\n每個關鍵字最多 ${count} 筆，` +
      `預估最多 ${(count * kws.length * LEAD_RECORD_COST).toFixed(2)} 美元（依實際筆數扣點）`
  },
  async execute(rawInput, ctx) {
    const input = rawInput as unknown as CollectInput
    const kws = splitKeywords(String(input.keywords ?? ''))
    if (!kws.length) return { ok: false, error: '請提供關鍵字' }
    const count = (LEAD_COUNT_OPTIONS as readonly number[]).includes(Number(input.count)) ? Number(input.count) : 20
    const blocked = await precheckUsage(ctx.userId, count * kws.length * LEAD_RECORD_COST)
    if (blocked) return { ok: false, error: blocked.error }
    const job = await createLeadJob(createAdminClient(), ctx.userId, {
      keywords: kws, location: String(input.location ?? '').trim(), count, language: 'zh-TW',
    })
    return { ok: true, job_id: job.id, status: job.status, next: '稍後用 check_prospect_leads（job_id）查詢結果' }
  },
}

export const checkProspectLeadsTool: AgentToolDef = {
  id: 'check_prospect_leads',
  description: '查詢 collect_prospect_leads 的名單蒐集進度；完成的查詢會寫入名單主檔並回報新增筆數。還在進行中就下一輪再查。',
  inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
  async execute(rawInput, ctx) {
    const admin = createAdminClient()
    const job = await processLeadJob(admin, admin, ctx.userId, String((rawInput as { job_id?: string }).job_id ?? ''))
    if (!job) return { ok: false, error: '找不到這個名單蒐集任務' }
    return {
      ok: true,
      status: job.status === 'done' ? 'done' : 'running',
      added: job.added,
      duplicated: job.duplicated,
      requests: ((job.requests ?? []) as { query: string; state: string; found?: number; error?: string }[])
        .map(r => ({ query: r.query, state: r.state, found: r.found ?? 0, error: r.error })),
    }
  },
}

interface ListInput { limit?: number; keyword?: string }

export const listProspectLeadsTool: AgentToolDef = {
  id: 'list_prospect_leads',
  description: '列出名單主檔中「有 Email、還沒聯絡過」的店家（評分高的優先），供撰寫開發信。keyword 可篩選名稱／類別／地址。',
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'number', description: `最多 ${MAX_LIST} 筆` },
      keyword: { type: 'string', description: '篩選字，例如「民宿」「宜蘭」' },
    },
    required: [],
  },
  async execute(rawInput, ctx) {
    const input = rawInput as unknown as ListInput
    const admin = createAdminClient()
    const [{ data: orgs }, { data: contacted }] = await Promise.all([
      admin.from('prospect_orgs').select('id, name, address, ai_category, raw')
        .eq('user_id', ctx.userId).order('last_seen_at', { ascending: false }).limit(2000),
      admin.from('lead_outreach').select('org_id').eq('user_id', ctx.userId),
    ])
    const done = new Set((contacted ?? []).map(r => r.org_id as string))
    const kw = String(input.keyword ?? '').trim()
    const limit = Math.min(MAX_LIST, Math.max(1, Number(input.limit) || 10))
    const leads = (orgs ?? [])
      .filter(o => !done.has(o.id as string))
      .map(o => {
        const raw = (o.raw ?? {}) as Record<string, unknown>
        return {
          id: o.id as string,
          name: o.name as string,
          address: (o.address as string | null) ?? '',
          category: (o.ai_category as string | null) ?? '',
          email: typeof raw.email === 'string' ? raw.email : '',
          website: typeof raw.website === 'string' ? raw.website : '',
          rating: Number(raw.rating) || 0,
        }
      })
      .filter(o => EMAIL_RE.test(o.email))
      .filter(o => !kw || `${o.name}${o.category}${o.address}`.includes(kw))
      .sort((a, b) => b.rating - a.rating)
    return { ok: true, total_available: leads.length, leads: leads.slice(0, limit) }
  },
}

interface EmailItem { org_id: string; subject: string; body: string }
interface SendInput { emails: EmailItem[] }

const OPT_OUT = '\n\n——\n若您不希望再收到此類來信，請直接回覆「不需要」，我們將不再與您聯繫。'

export const sendProspectEmailsTool: AgentToolDef = {
  id: 'send_prospect_emails',
  description:
    `寄開發信給名單中的店家（org_id 來自 list_prospect_leads）。每批最多 ${MAX_EMAILS_PER_BATCH} 封，每批先送真人核准，每天最多 ${DAILY_EMAIL_LIMIT} 封。` +
    '每封都要針對該店家個人化（提到店名或所在地），內容只能用公司資料中的事實，不可誇大或編造；系統會自動附上退訂說明，回信會寄到老闆的信箱。',
  inputSchema: {
    type: 'object',
    properties: {
      emails: {
        type: 'array',
        items: {
          type: 'object',
          properties: { org_id: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string', description: '純文字內文' } },
          required: ['org_id', 'subject', 'body'],
        },
      },
    },
    required: ['emails'],
  },
  async requiresApproval() { return true },
  approvalSummary(rawInput) {
    const emails = ((rawInput as unknown as SendInput).emails ?? []).slice(0, MAX_EMAILS_PER_BATCH)
    const first = emails[0]
    return `✉️ 開發信 ${emails.length} 封（核准後立即寄出）\n` +
      (first ? `\n第一封：\n主旨：${first.subject}\n${first.body}\n` : '') +
      (emails.length > 1 ? `\n其餘主旨：\n${emails.slice(1).map(e => `・${e.subject}`).join('\n')}` : '')
  },
  async execute(rawInput, ctx) {
    const items = ((rawInput as unknown as SendInput).emails ?? []).slice(0, MAX_EMAILS_PER_BATCH)
    if (!items.length) return { ok: false, error: '沒有要寄的信' }
    if (!process.env.RESEND_API_KEY) return { ok: false, error: 'RESEND_API_KEY 未設定' }
    const admin = createAdminClient()

    const since = new Date(Date.now() - 24 * 3600_000).toISOString()
    const { count: sentToday } = await admin.from('lead_outreach').select('id', { count: 'exact', head: true })
      .eq('user_id', ctx.userId).eq('channel', 'email').gte('created_at', since)
    const room = DAILY_EMAIL_LIMIT - (sentToday ?? 0)
    if (room <= 0) return { ok: false, error: `24 小時內已寄 ${sentToday} 封，已達每日上限 ${DAILY_EMAIL_LIMIT} 封，請明天再寄` }

    const blocked = await precheckUsage(ctx.userId, EMAIL_SEND_COST * items.length)
    if (blocked) return { ok: false, error: blocked.error }

    const [{ data: orgs }, { data: contacted }, { data: profile }] = await Promise.all([
      admin.from('prospect_orgs').select('id, name, raw').eq('user_id', ctx.userId).in('id', items.map(i => i.org_id)),
      admin.from('lead_outreach').select('org_id').eq('user_id', ctx.userId).in('org_id', items.map(i => i.org_id)),
      admin.from('profiles').select('email').eq('id', ctx.userId).maybeSingle(),
    ])
    const orgById = new Map((orgs ?? []).map(o => [o.id as string, o]))
    const done = new Set((contacted ?? []).map(r => r.org_id as string))
    const fromEmail = process.env.RESEND_FROM_EMAIL ?? 'marketing@aigate.app'
    const fromName = process.env.RESEND_FROM_NAME ?? 'AI Gate 行銷'
    const replyTo = (profile?.email as string | undefined) || undefined
    const resend = new Resend(process.env.RESEND_API_KEY)
    const today = new Date().toISOString().slice(0, 10)

    const results: { org_id: string; name?: string; ok: boolean; error?: string }[] = []
    for (const item of items) {
      if (results.filter(r => r.ok).length >= room) { results.push({ org_id: item.org_id, ok: false, error: '已達每日上限' }); continue }
      const org = orgById.get(item.org_id)
      const email = String(((org?.raw ?? {}) as Record<string, unknown>).email ?? '')
      if (!org || !EMAIL_RE.test(email)) { results.push({ org_id: item.org_id, ok: false, error: '名單中找不到此店家或沒有 Email' }); continue }
      if (done.has(item.org_id)) { results.push({ org_id: item.org_id, name: org.name as string, ok: false, error: '已聯絡過，不重複寄' }); continue }
      const subject = String(item.subject ?? '').trim().slice(0, 150)
      const body = String(item.body ?? '').trim().slice(0, 5000)
      if (!subject || !body) { results.push({ org_id: item.org_id, name: org.name as string, ok: false, error: '主旨或內文空白' }); continue }
      const text = body + OPT_OUT
      try {
        const { error } = await resend.emails.send({
          from: `${fromName} <${fromEmail}>`,
          to: [email],
          subject,
          text,
          html: text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>'),
          ...(replyTo ? { replyTo } : {}),
        })
        if (error) throw new Error(error.message)
        await admin.from('lead_outreach').upsert({
          user_id: ctx.userId, org_id: item.org_id, channel: 'email', url: `mailto:${email}`,
          status: 'messaged', picked_on: today, message: `${subject}\n\n${body}`, updated_at: new Date().toISOString(),
        }, { onConflict: 'user_id,org_id' })
        done.add(item.org_id)
        results.push({ org_id: item.org_id, name: org.name as string, ok: true })
      } catch (e) {
        results.push({ org_id: item.org_id, name: org.name as string, ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    }
    const sent = results.filter(r => r.ok).length
    if (sent > 0) await chargeUsage(ctx.userId, EMAIL_SEND_COST * sent, `[agent] 開發信 ${sent} 封`)
    return { ok: sent > 0, sent, results }
  },
}

export const LEAD_TOOLS: Record<string, AgentToolDef> = {
  [collectProspectLeadsTool.id]: collectProspectLeadsTool,
  [checkProspectLeadsTool.id]: checkProspectLeadsTool,
  [listProspectLeadsTool.id]: listProspectLeadsTool,
  [sendProspectEmailsTool.id]: sendProspectEmailsTool,
}
