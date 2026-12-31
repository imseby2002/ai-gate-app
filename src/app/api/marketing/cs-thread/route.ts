/**
 * GET /api/marketing/cs-thread
 *  - 無 to 參數：回傳對話清單（依最後聯絡時間排序）+ 各對話是否真人接管中
 *  - 帶 to + platform：回傳該客戶的完整對話氣泡串 + 是否接管中
 *
 * 對話氣泡來源 = cs_messages（每列含客戶訊息 message 與回覆 reply，
 * reply 由 intent 區分 'agent'（真人）或 AI）。
 */
import { loadChannelCredentials } from '@/lib/channels/resolve'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getBnbContext } from '@/lib/bnb/context'
import { isHandoffActive, getHumanIdleMinutes, STAFF_ACTIVE_SUBJECT, MANUAL_FLAG_INTENT, PERSISTENT_TICKET_INTENTS } from '@/lib/cs/handoff'
import { findGuestBooking } from '@/lib/cs/stay-nights'
import { findGuestReservation, extractPhones } from '@/lib/reserve/cs-context'
import { csPlatformToKind, normalizeIdentity } from '@/lib/crm/normalize'
import { scopeOwnerOf } from '@/lib/crm/scope'

// 這位客人在統一客戶系統（CRM）的客戶檔案 id，供收件匣「客戶檔案」連結直接開啟
async function findCrmContactId(ownerId: string, platform: string, fromId: string): Promise<string | null> {
  const kind = csPlatformToKind(platform)
  const value = kind ? normalizeIdentity(kind, fromId) : null
  if (!kind || !value) return null
  const admin = createAdminClient()
  const scopeOwner = await scopeOwnerOf(admin, ownerId)
  const { data } = await admin.from('crm_identities').select('contact_id')
    .eq('owner_id', scopeOwner).eq('kind', kind).eq('value', value).maybeSingle()
  return (data?.contact_id as string | undefined) ?? null
}

// 需要真人處理的提醒：7 天內未結案、且不是「員工正在回覆」自動開的接管工單
// （客人要求真人、現場狀況、付款待確認、查無訂單、發票等）。按「已處理」會把這些工單結案。
const ALERT_DAYS = 7
interface AlertInfo { intents: string[]; ticketIds: string[]; notes: string[] }

interface Bubble {
  side: 'in' | 'out'
  sender: 'customer' | 'ai' | 'agent'
  text: string
  at: string
  image?: string
  /** 可被引用的訊息：客人訊息為 cs_messages.id，我方訊息為 'ref:' + cs_sent_refs.id */
  id?: string
  /** 真人回覆引用的客人訊息內容 */
  replyTo?: string
}

const THREAD_PAGE = 50
const AROUND_BEFORE = 50
const AROUND_AFTER = 50
const CUSTOMER_COLS = 'platform, from_id, name, stage, message_count, last_message_at, facts'
interface CustomerRow {
  platform: string
  from_id: string
  name: string | null
  stage: string | null
  message_count: number | null
  last_message_at: string | null
  facts: unknown
}

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase, 'cs')
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const sp = req.nextUrl.searchParams
  const industry = sp.get('industry') ?? 'homestay'
  const to = sp.get('to')
  const platform = sp.get('platform')

  // 接管狀態與提醒工單：跟下面的訊息查詢同時進行，不必等它查完才開始查訊息（切換客戶較快）
  const metaPromise = (async () => {
    // 目前真人接管中的客戶——與 cs-webhook 的 hasOpenHandoff 用同一套規則（src/lib/cs/handoff.ts），
    // 不然會顯示已接管、實際上 AI 早就在回了，員工誤以為有人在處理。
    const staleCutoff = new Date(Date.now() - 2 * 3600_000).toISOString()
    let aq = supabase
      .from('cs_tickets').select('id, from_id, intent, subject, created_at')
      .eq('user_id', ctx.ownerId)
      .in('status', ['open', 'in_progress'])
      .order('created_at', { ascending: false }).limit(500)
    if (to) aq = aq.eq('from_id', to)
    const [{ data: openTickets }, idleMinutes, { data: alertRows }] = await Promise.all([
      supabase
        .from('cs_tickets').select('from_id, subject, created_at')
        .eq('user_id', ctx.ownerId).eq('intent', '人工客服請求')
        .in('status', ['open', 'in_progress'])
        .gte('created_at', staleCutoff),
      getHumanIdleMinutes(supabase, ctx.ownerId),
      aq,
    ])
    const takeoverSet = new Set((openTickets ?? [])
      .filter(t => isHandoffActive(t as { subject: string | null; created_at: string }, idleMinutes))
      .map(t => t.from_id))

    const alertMap = new Map<string, AlertInfo>()
    {
      for (const r of alertRows ?? []) {
        if (!r.from_id || r.subject === STAFF_ACTIVE_SUBJECT) continue
        // 一般工單只提醒 7 天內的；手動標記與付款確認要等處理完才消失
        const recent = new Date(r.created_at).getTime() >= Date.now() - ALERT_DAYS * 86_400_000
        if (!recent && !PERSISTENT_TICKET_INTENTS.includes(r.intent ?? '')) continue
        const a = alertMap.get(r.from_id) ?? { intents: [], ticketIds: [], notes: [] }
        a.ticketIds.push(r.id)
        if (r.intent === MANUAL_FLAG_INTENT && r.subject) a.notes.push(r.subject)
        if (r.intent && !a.intents.includes(r.intent)) a.intents.push(r.intent)
        alertMap.set(r.from_id, a)
      }
    }
    return { takeoverSet, alertMap }
  })()
  metaPromise.catch(() => {})  // 提早回傳（例如 part=profile）時不留未處理的 rejection

  // ── 單一對話 thread ────────────────────────────────────────────────────────
  if (to && platform) {
    // 預設載入最新 50 則（每次開啟或送出都會重載，筆數影響 Supabase 流量）；before＝往前載入更早的訊息；around＝從搜尋結果開啟，載入該則訊息前後
    const before = sp.get('before')
    const around = sp.get('around')
    const custPromise = supabase
      .from('cs_customers')
      .select('summary, summarized_at, name, facts')
      .eq('user_id', ctx.ownerId).eq('platform', platform).eq('from_id', to).eq('industry', industry)
      .maybeSingle()
    // part=profile：只回訂房／預約／CRM 資訊（收件匣先顯示對話，再另外補這些，切換客戶不用等）
    if (sp.get('part') === 'profile') {
      const [{ data: custRow }, { data: recent }] = await Promise.all([
        custPromise,
        supabase.from('cs_messages').select('message').eq('user_id', ctx.ownerId).eq('platform', platform).eq('from_id', to)
          .order('created_at', { ascending: false }).limit(THREAD_PAGE),
      ])
      const facts = custRow?.facts as Record<string, unknown> | null
      const [booking, reservation, crmContactId] = await Promise.all([
        findGuestBooking(createAdminClient(), ctx.ownerId, facts, custRow?.name).catch(() => null),
        findGuestReservation(ctx.ownerId, {
          phones: [String(facts?.phone ?? ''), ...extractPhones((recent ?? []).map(r => r.message as string | null))],
          names: [String(facts?.confirmedName ?? ''), custRow?.name],
        }).catch(() => null),
        findCrmContactId(ctx.ownerId, platform, to).catch(() => null),
      ])
      // OTA 平台：帶出連接器擬好的 AI 建議稿，讓收件匣開啟對話時預填（可編輯後送出）
      let suggestedReply: string | null = null
      if (platform === 'booking_com' || platform === 'agoda' || platform === 'trip_com') {
        const { data: d } = await createAdminClient().from('connector_cs_messages')
          .select('draft_reply').eq('user_id', ctx.ownerId)
          .eq('platform', platform).eq('reservation_id', to).in('draft_status', ['new', 'send_failed'])
          .order('created_at', { ascending: false }).limit(1).maybeSingle()
        if (d?.draft_reply && String(d.draft_reply).trim()) suggestedReply = String(d.draft_reply)
      }
      return NextResponse.json({ booking, reservation, crmContactId, suggestedReply })
    }
    const base = () => supabase
      .from('cs_messages')
      .select('*')
      .eq('user_id', ctx.ownerId)
      .eq('platform', platform)
      .eq('from_id', to)
    let rows: { id?: string; message: string | null; reply: string | null; intent: string | null; created_at: string; image_path?: string | null; reply_to_text?: string | null; platform_msg_id?: string | null; quote_token?: string | null }[] = []
    let hasOlder = false
    let hasNewer = false
    if (around) {
      const [older, newer] = await Promise.all([
        base().lt('created_at', around).order('created_at', { ascending: false }).limit(AROUND_BEFORE + 1),
        base().gte('created_at', around).order('created_at', { ascending: true }).limit(AROUND_AFTER + 1),
      ])
      const err = older.error ?? newer.error
      if (err) return NextResponse.json({ error: err.message }, { status: 500 })
      hasOlder = (older.data ?? []).length > AROUND_BEFORE
      hasNewer = (newer.data ?? []).length > AROUND_AFTER
      rows = [...(older.data ?? []).slice(0, AROUND_BEFORE).reverse(), ...(newer.data ?? []).slice(0, AROUND_AFTER)]
    } else {
      let rq = base()
      if (before) rq = rq.lt('created_at', before)
      const { data, error } = await rq.order('created_at', { ascending: false }).limit(THREAD_PAGE + 1)
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      hasOlder = (data ?? []).length > THREAD_PAGE
      rows = (data ?? []).slice(0, THREAD_PAGE).reverse()
    }

    // 圖片（私有 bucket）→ 換成 1 小時有效的簽名網址；已卸載到 Drive 的改用縮圖或代理串流
    const imagePaths = rows.map(r => r.image_path).filter((p): p is string => !!p)
    const signed = new Map<string, string>()
    if (imagePaths.length) {
      const adminCli = createAdminClient()
      const { data: urls } = await adminCli.storage.from('cs-media').createSignedUrls(imagePaths, 3600)
      for (const u of urls ?? []) if (u.path && u.signedUrl) signed.set(u.path, u.signedUrl)
      // 原檔已搬 Drive 而簽不到的，查卸載紀錄：有縮圖用縮圖，否則用代理串流
      const missing = imagePaths.filter(p => !signed.has(p))
      if (missing.length) {
        const { data: offs } = await adminCli.from('storage_offload')
          .select('path, thumb_path, drive_file_id')
          .eq('bucket', 'cs-media')
          .in('path', missing)
        for (const o of offs ?? []) {
          if (!o.drive_file_id) continue
          if (o.thumb_path) {
            const { data: t } = await adminCli.storage.from('cs-media').createSignedUrl(o.thumb_path as string, 3600)
            if (t?.signedUrl) { signed.set(o.path as string, t.signedUrl); continue }
          }
          signed.set(o.path as string, `/api/marketing/cs-media?path=${encodeURIComponent(o.path as string)}`)
        }
      }
    }

    // 我方送出訊息的平台 id（cs_sent_refs）：依「同一段文字、時間相近」對到對話氣泡，有對到的才能被引用
    const refByText = new Map<string, { id: string; at: number }[]>()
    if (rows.length) {
      const from = new Date(new Date(rows[0].created_at).getTime() - 10 * 60_000).toISOString()
      const until = new Date(new Date(rows[rows.length - 1].created_at).getTime() + 10 * 60_000).toISOString()
      const { data: refs } = await createAdminClient().from('cs_sent_refs').select('id, text, created_at')
        .eq('user_id', ctx.ownerId).eq('platform', platform).eq('from_id', to)
        .gte('created_at', from).lte('created_at', until)
      for (const r of refs ?? []) {
        const k = String(r.text)
        refByText.set(k, [...(refByText.get(k) ?? []), { id: r.id as string, at: new Date(r.created_at as string).getTime() }])
      }
    }
    const outRefId = (text: string, at: string) => {
      const t = new Date(at).getTime()
      const hit = (refByText.get(text) ?? []).find(r => Math.abs(r.at - t) < 10 * 60_000)
      return hit ? `ref:${hit.id}` : undefined
    }

    const bubbles: Bubble[] = []
    for (const r of rows ?? []) {
      if (r.image_path) {
        const fromAgent = r.intent === 'agent'
        bubbles.push({
          side: fromAgent ? 'out' : 'in', sender: fromAgent ? 'agent' : 'customer',
          text: signed.has(r.image_path) ? '' : '【圖片】', image: signed.get(r.image_path), at: r.created_at,
          ...(!fromAgent && (r.platform_msg_id || r.quote_token) ? { id: r.id } : {}),
        })
        continue
      }
      if (r.message && String(r.message).trim()) {
        bubbles.push({ side: 'in', sender: 'customer', text: r.message, at: r.created_at, ...(r.platform_msg_id || r.quote_token ? { id: r.id } : {}) })
      }
      if (r.reply && String(r.reply).trim()) {
        bubbles.push({
          side: 'out',
          sender: r.intent === 'agent' ? 'agent' : 'ai',
          text: r.reply,
          at: r.created_at,
          ...(r.reply_to_text ? { replyTo: r.reply_to_text } : {}),
          ...(outRefId(r.reply, r.created_at) ? { id: outRefId(r.reply, r.created_at) } : {}),
        })
      }
    }
    const [{ data: custRow }, { takeoverSet, alertMap }] = await Promise.all([custPromise, metaPromise])
    // 往前翻頁、或前端輪詢（lite=1）時不重查訂房／預約／CRM
    const lite = sp.get('lite') === '1'
    const facts = custRow?.facts as Record<string, unknown> | null
    const [booking, reservation, crmContactId] = before || lite ? [undefined, undefined, undefined] : await Promise.all([
      findGuestBooking(createAdminClient(), ctx.ownerId, facts, custRow?.name).catch(() => null),
      findGuestReservation(ctx.ownerId, {
        phones: [String(facts?.phone ?? ''), ...extractPhones(rows.map(r => r.message))],
        names: [String(facts?.confirmedName ?? ''), custRow?.name],
      }).catch(() => null),
      findCrmContactId(ctx.ownerId, platform, to).catch(() => null),
    ])

    return NextResponse.json({
      bubbles, hasOlder, hasNewer, takeover: takeoverSet.has(to),
      summary: custRow?.summary ?? null, summarizedAt: custRow?.summarized_at ?? null,
      booking, reservation, crmContactId, alert: alertMap.get(to) ?? null,
    })
  }

  // ── 對話清單 ────────────────────────────────────────────────────────────────
  const { takeoverSet, alertMap } = await metaPromise
  const limit = Math.min(parseInt(sp.get('limit') ?? '500'), 1000)
  let q = supabase
    .from('cs_customers')
    .select(CUSTOMER_COLS)
    .eq('user_id', ctx.ownerId)
    .order('last_message_at', { ascending: false })
    .limit(limit)
  if (industry) q = q.eq('industry', industry)
  if (platform && platform !== 'all') q = q.eq('platform', platform)

  // 搜尋：客戶名稱／ID，或過往對話內容（客人訊息、AI 與真人回覆）
  const search = (sp.get('q') ?? '').trim().slice(0, 100)
  const matchMap = new Map<string, string>()
  const matchAtMap = new Map<string, string>()
  let customers: CustomerRow[] | null
  if (search) {
    const pat = `%${search.replace(/[\\%_]/g, m => '\\' + m)}%`
    const custBase = () => {
      let cq = supabase.from('cs_customers').select(CUSTOMER_COLS).eq('user_id', ctx.ownerId)
      if (industry) cq = cq.eq('industry', industry)
      if (platform && platform !== 'all') cq = cq.eq('platform', platform)
      return cq
    }
    const msgBase = () => supabase.from('cs_messages')
      .select('platform, from_id, message, reply, created_at')
      .eq('user_id', ctx.ownerId)
      .order('created_at', { ascending: false }).limit(500)
    const [byName, byId, byMsg, byReply] = await Promise.all([
      custBase().ilike('name', pat).limit(200),
      custBase().ilike('from_id', pat).limit(200),
      msgBase().ilike('message', pat),
      msgBase().ilike('reply', pat),
    ])
    const err = byName.error ?? byId.error ?? byMsg.error ?? byReply.error
    if (err) return NextResponse.json({ error: err.message }, { status: 500 })

    const lower = search.toLowerCase()
    const snippet = (text: string) => {
      const i = text.toLowerCase().indexOf(lower)
      if (i < 0) return text.slice(0, 60)
      const start = Math.max(0, i - 20)
      const end = Math.min(text.length, i + search.length + 40)
      return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`
    }
    const latest = new Map<string, { at: string; text: string }>()
    for (const r of [...(byMsg.data ?? []), ...(byReply.data ?? [])]) {
      const key = `${r.platform}:${r.from_id}`
      const text = [r.message, r.reply].find(t => t && String(t).toLowerCase().includes(lower)) as string | undefined
      if (!text) continue
      const prev = latest.get(key)
      if (!prev || r.created_at > prev.at) latest.set(key, { at: r.created_at, text })
    }
    for (const [key, v] of latest) { matchMap.set(key, snippet(v.text)); matchAtMap.set(key, v.at) }

    const rows = new Map<string, CustomerRow>()
    for (const c of [...(byName.data ?? []), ...(byId.data ?? [])] as CustomerRow[]) rows.set(`${c.platform}:${c.from_id}`, c)
    const msgIds = [...new Set([...latest.keys()].filter(k => !rows.has(k)).map(k => k.slice(k.indexOf(':') + 1)))].slice(0, 200)
    if (msgIds.length) {
      const { data: more, error: moreErr } = await custBase().in('from_id', msgIds)
      if (moreErr) return NextResponse.json({ error: moreErr.message }, { status: 500 })
      for (const c of (more ?? []) as CustomerRow[]) {
        const key = `${c.platform}:${c.from_id}`
        if (latest.has(key)) rows.set(key, c)
      }
    }
    customers = [...rows.values()].sort((a, b) => String(b.last_message_at ?? '').localeCompare(String(a.last_message_at ?? '')))
  } else {
    const { data, error } = await q
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    customers = data as CustomerRow[] | null
  }

  // 自動解析缺漏的客戶名稱（從歷史訊息、訂房確認姓名或 LINE Profile API）並非同步回填
  const missingList = (customers ?? []).filter(c => !c.name?.trim())
  if (missingList.length > 0) {
    const missingIds = missingList.map(c => c.from_id)
    const nameMap = new Map<string, string>()

    try {
      const { data: msgRows } = await supabase
        .from('cs_messages')
        .select('from_id, from_name')
        .eq('user_id', ctx.ownerId)
        .in('from_id', missingIds)
        .not('from_name', 'is', null)
        .order('created_at', { ascending: false })

      for (const m of msgRows ?? []) {
        if (m.from_name && !nameMap.has(m.from_id)) {
          nameMap.set(m.from_id, m.from_name)
        }
      }
    } catch { /* ignore */ }

    for (const c of missingList) {
      if (!nameMap.has(c.from_id)) {
        const facts = c.facts as Record<string, string> | null
        if (facts?.confirmedName && typeof facts.confirmedName === 'string') {
          nameMap.set(c.from_id, facts.confirmedName.trim())
        }
      }
    }

    const stillMissingLine = missingList.filter(c => (c.platform === 'line' || c.platform === 'line-oa') && !nameMap.has(c.from_id))
    if (stillMissingLine.length > 0) {
      try {
        const cred = await loadChannelCredentials(ctx.ownerId, 'line', 'cs')
        const token = cred.line_channel_access_token || cred.channel_access_token
        if (token) {
          const toFetch = stillMissingLine.slice(0, 15)
          await Promise.allSettled(toFetch.map(async (c) => {
            try {
              const res = await fetch(`https://api.line.me/v2/bot/profile/${c.from_id}`, {
                headers: { Authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(3000),
              })
              if (res.ok) {
                const d = await res.json()
                if (d.displayName) nameMap.set(c.from_id, d.displayName)
              }
            } catch { /* ignore */ }
          }))
        }
      } catch { /* ignore */ }
    }

    const updates: Array<{ from_id: string; name: string }> = []
    for (const c of customers ?? []) {
      if (!c.name && nameMap.has(c.from_id)) {
        c.name = nameMap.get(c.from_id) ?? null
        updates.push({ from_id: c.from_id, name: c.name ?? "" })
      }
    }

    if (updates.length > 0) {
      void Promise.allSettled(
        updates.map(u => supabase
          .from('cs_customers')
          .update({ name: u.name, updated_at: new Date().toISOString() })
          .eq('user_id', ctx.ownerId)
          .eq('from_id', u.from_id)
        )
      )
    }
  }

  // 每位客人最後一則訊息預覽（比照 LINE 官方帳號名單：名字下方顯示最新一則對話）
  // 並據「最新一則」判定是否未回覆：最新為客人訊息(message 有、reply 空)＝未回覆。
  const previewMap = new Map<string, string>()
  const unrepliedSet = new Set<string>()
  try {
    let pq = supabase.from('cs_messages')
      .select('platform, from_id, message, reply, created_at')
      .eq('user_id', ctx.ownerId)
      .order('created_at', { ascending: false }).limit(3000)
    if (platform && platform !== 'all') pq = pq.eq('platform', platform)
    const { data: recent } = await pq
    const seen = new Set<string>()
    for (const m of recent ?? []) {
      const key = `${m.platform}:${m.from_id}`
      if (!seen.has(key)) {   // 第一次遇到＝該對話最新一則
        seen.add(key)
        if (String(m.message ?? '').trim() && !String(m.reply ?? '').trim()) unrepliedSet.add(key)
      }
      if (previewMap.has(key)) continue
      const text = String((m.reply || m.message) ?? '').replace(/\[圖片\]\s*\S+/g, '[圖片]').replace(/\s+/g, ' ').trim()
      if (text) previewMap.set(key, text.slice(0, 60))
    }
  } catch { /* 預覽取不到就不顯示 */ }

  const conversations = (customers ?? []).map(c => ({
    platform: c.platform,
    from_id: c.from_id,
    name: c.name,
    stage: c.stage,
    messageCount: c.message_count,
    lastMessageAt: c.last_message_at,
    takeover: takeoverSet.has(c.from_id),
    unreplied: unrepliedSet.has(`${c.platform}:${c.from_id}`),
    match: matchMap.get(`${c.platform}:${c.from_id}`) ?? null,
    matchAt: matchAtMap.get(`${c.platform}:${c.from_id}`) ?? null,
    preview: previewMap.get(`${c.platform}:${c.from_id}`) ?? null,
    alert: alertMap.get(c.from_id) ?? null,
  }))
  // 未回覆排在最前面（其餘維持 last_message_at 新到舊）
  conversations.sort((a, b) => {
    if (a.unreplied !== b.unreplied) return a.unreplied ? -1 : 1
    return String(b.lastMessageAt ?? '').localeCompare(String(a.lastMessageAt ?? ''))
  })

  return NextResponse.json({ conversations, convos: conversations })
}
