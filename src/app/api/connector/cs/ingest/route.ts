// POST /api/connector/cs/ingest — OTA 連接器客服入站。
// 連接器在使用者已登入的 OTA 後台（目前 Booking.com 收件匣）唯讀讀到客人訊息，送來這裡；
// 此端點對每則「客人（GUEST）新訊息」用現有 AI 回覆產生器擬一則草稿，存起來先給房東看，
// 不自動送出（出站之後另接，沿用客服 handoff 閘）。以裝置 Bearer token 驗證。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'
import { isHandoffActive, getHumanIdleMinutes } from '@/lib/cs/handoff'
import { getAIReply, loadCsKnowledge } from '@/app/api/marketing/cs-webhook/[platform]/[userId]/route'

interface InMsg {
  reservationId?: string; guestName?: string; messageId?: string
  content?: string; created?: string; sender?: string; replyNeeded?: boolean
}
// 全部對話（含已回覆）：每個對話的最後一則，供收件匣列出所有對話，不只未回覆
interface InConv {
  reservationId?: string; guestName?: string; lastText?: string
  lastSender?: string; lastAt?: string; lastMessageId?: string
}

type Admin = ReturnType<typeof createAdminClient>

export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res || !auth.device) return auth.res ?? NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const platform: string = typeof body?.platform === 'string' ? body.platform : 'booking_com'
  const messages: InMsg[] = Array.isArray(body?.messages) ? body.messages : []
  const replied: string[] = Array.isArray(body?.replied) ? body.replied.filter((x: unknown) => typeof x === 'string').slice(0, 300) : []
  const conversations: InConv[] = Array.isArray(body?.conversations) ? body.conversations.slice(0, 300) : []
  if (messages.length === 0 && replied.length === 0 && conversations.length === 0) return NextResponse.json({ error: '沒有訊息' }, { status: 400 })
  if (messages.length > 200) return NextResponse.json({ error: '單次最多 200 則' }, { status: 400 })

  const admin = createAdminClient()
  const result = { stored: 0, drafted: 0, skipped: 0, queued: 0, dismissed: 0, errors: [] as string[] }
  // 診斷追蹤：記錄本批每則訊息的處理決策（不含訊息內容），供定位「未回覆沒進草稿」
  const trace: Array<{ res?: string; sender?: string; clen: number; action: string }> = []

  // 對帳：Booking 顯示「已回覆」的訂單，清掉其還掛在待處理的舊草稿（與未回覆清單同步）
  if (replied.length) {
    const { data: dis } = await admin.from('connector_cs_messages')
      .update({ draft_status: 'dismissed' })
      .eq('user_id', userId).eq('platform', platform).in('reservation_id', replied)
      .in('draft_status', ['new', 'to_send']).select('id')
    result.dismissed = dis?.length ?? 0
  }

  // 自動送設定（預設關）：開啟後才會在「沒有真人接管該對話」時，把草稿自動排入出站佇列（沿用 handoff 閘）
  const { data: pref } = await admin.from('cs_data_sources').select('config')
    .eq('user_id', userId).eq('type', 'source_prefs').maybeSingle()
  const autoSend = (pref?.config as { otaAutoSend?: boolean } | null)?.otaAutoSend === true
  const idleMinutes = autoSend ? await getHumanIdleMinutes(admin, userId) : 0

  // 走完整客服管線：載入該房東的客服設定（知識庫、定價、訂房流程、付款資訊…）一次
  let csKnowledge: Awaited<ReturnType<typeof loadCsKnowledge>> | null = null
  try { csKnowledge = await loadCsKnowledge(userId) } catch { csKnowledge = null }

  for (const m of messages) {
    const tr = { res: m.reservationId, sender: m.sender, clen: (m.content || '').length, action: '' }
    trace.push(tr)
    // 未回覆以 Booking 的 isReplyNeeded 為準：客人(GUEST)訊息、或連接器標記需回覆者都建卡片
    if (!m?.messageId) { result.skipped++; tr.action = 'skip-no-msgid'; continue }
    if (m.sender !== 'GUEST' && !m.replyNeeded) { result.skipped++; tr.action = 'skip-not-guest'; continue }
    // 必須有訂單號才建草稿：無訂單號無法辨識是誰、也無法經連接器回覆（跳過避免無名草稿）
    if (!m.reservationId) { result.skipped++; tr.action = 'skip-no-res'; continue }

    // 融合進統一客服收件匣：把客人訊息鏡射到 cs_customers/cs_messages，讓 OTA 對話與 LINE/WhatsApp 並列顯示
    if (m.sender === 'GUEST' && (m.content || '').trim()) {
      try { await mirrorGuestToInbox(admin, userId, platform, m) } catch (e) { result.errors.push(`${m.messageId}: mirror ${String(e)}`) }
    }

    // 防重複自動送：這則客人訊息若已經送出過回覆(sent)，不要再擬稿/再排程（避免每輪重送造成連續多則回覆）
    const { data: sentRow } = await admin.from('connector_cs_messages').select('id')
      .eq('user_id', userId).eq('message_id', m.messageId).eq('draft_status', 'sent').maybeSingle()
    if (sentRow) { result.skipped++; tr.action = 'skip-already-sent'; continue }

    // 一對話一草稿：找該訂單目前仍在處理中的草稿
    const { data: activeRows } = await admin.from('connector_cs_messages')
      .select('id, message_id, content, draft_status')
      .eq('user_id', userId).eq('platform', platform).eq('reservation_id', m.reservationId)
      .in('draft_status', ['new', 'send_failed', 'to_send', 'sending'])
      .order('created_at', { ascending: false })
    const rows = activeRows ?? []
    // 正在送出中／已排入出站 → 不打斷，這批先略過
    if (rows.some(r => r.draft_status === 'to_send' || r.draft_status === 'sending')) { result.skipped++; tr.action = 'skip-busy'; continue }
    const existing = rows.find(r => r.draft_status === 'new' || r.draft_status === 'send_failed')
    // 內容沒變且已有可用草稿(new)→不重擬；但 send_failed 同內容要讓它重新浮現，不可略過
    if (existing && existing.draft_status === 'new' && existing.message_id === m.messageId && (existing.content || '') === (m.content || '')) { result.skipped++; tr.action = 'skip-same'; continue }

    // 擬草稿：走完整客服管線 getAIReply（preview 模式：不建工單、不通知、不寫入身分事實），
    // 付款／訂房／身分查詢等規則與真人客服完全一致。
    // 只有客人(GUEST)的最後訊息才擬稿；若是我方最後發言但 Booking 仍判需回覆，先建空稿卡片讓房東看到。
    let draft: string | null = null, provider: string | null = null
    if (m.sender === 'GUEST' && (m.content || '').trim() && csKnowledge) {
      try {
        const reply = await getAIReply(
          m.content || '', csKnowledge, [], userId, '', '',
          undefined, undefined, platform, String(m.reservationId || ''),
          false, undefined, '', '', '', true,
        )
        if (reply) { draft = reply; provider = 'cs-pipeline' }
      } catch (e) { result.errors.push(`${m.messageId}: draft ${String(e)}`) }
    }

    // 自動送決策：開啟自動送 且 有草稿 且「該對話沒有真人接管中」→ 排入出站佇列（to_send）；否則草稿（new）
    let draftStatus = 'new'
    if (autoSend && draft) {
      const handoff = await isConversationHandoff(admin, userId, `${platform}:${m.reservationId}`, idleMinutes)
      if (!handoff) draftStatus = 'to_send'
    }

    const payload = {
      guest_name: m.guestName || null, message_id: m.messageId, content: m.content || null,
      sender: m.sender, msg_created_at: m.created || null,
      draft_reply: draft, draft_provider: provider, draft_status: draftStatus,
      send_error: null, sent_at: null, sent_message_id: null,
    }
    // 先清掉同 messageId 的已忽略殘列（它們無用途），避免寫入時撞唯一鍵 (user_id, message_id)
    await admin.from('connector_cs_messages').delete()
      .eq('user_id', userId).eq('message_id', m.messageId).eq('draft_status', 'dismissed')

    if (existing) {
      // 覆蓋更新該對話的草稿，並把同訂單其他殘留草稿標為已忽略（維持一對話一草稿）
      const { error } = await admin.from('connector_cs_messages').update(payload).eq('id', existing.id)
      if (error) { result.errors.push(`${m.messageId}: ${error.message}`); tr.action = 'err-update'; continue }
      const others = rows.filter(r => r.id !== existing.id).map(r => r.id)
      if (others.length) await admin.from('connector_cs_messages').update({ draft_status: 'dismissed' }).in('id', others)
      tr.action = 'update'
    } else {
      // upsert 依唯一鍵 (user_id, message_id)：同 messageId 若已有舊列（常是先前 dismissed 的）
      // 直接更新復活，避免撞唯一鍵而整筆未回覆進不來
      const { error } = await admin.from('connector_cs_messages')
        .upsert({ user_id: userId, platform, reservation_id: m.reservationId, ...payload }, { onConflict: 'user_id,message_id' })
      if (error) { result.errors.push(`${m.messageId}: ${error.message}`); tr.action = 'err-insert'; continue }
      tr.action = 'insert'
    }
    result.stored++; if (draft) result.drafted++; if (draftStatus === 'to_send') result.queued++
  }

  // 全部對話鏡射：讓已回覆的對話也列在收件匣（未回覆由上方 messages 走豐富內容，這裡補齊其餘）
  for (const c of conversations) {
    if (!c?.reservationId || !c?.lastMessageId) continue
    try { await mirrorConversationToInbox(admin, userId, platform, c) } catch (e) { result.errors.push(`${c.reservationId}: conv ${String(e)}`) }
  }

  // 寫入診斷追蹤（最後一批）：供定位為何某些未回覆沒進草稿
  try {
    const logConfig = { trace, replied, msgCount: messages.length, result, at: new Date().toISOString() }
    const { data: lg } = await admin.from('cs_data_sources').select('id')
      .eq('user_id', userId).eq('type', 'connector_ingest_log').maybeSingle()
    if (lg?.id) await admin.from('cs_data_sources').update({ config: logConfig }).eq('id', lg.id)
    else await admin.from('cs_data_sources').insert({ user_id: userId, type: 'connector_ingest_log', name: 'ingest 追蹤', config: logConfig })
  } catch {}

  return NextResponse.json({ ok: true, ...result })
}

// 把一則 OTA 客人訊息鏡射到統一收件匣（cs_customers 清單 + cs_messages 氣泡串）。
// from_id＝訂單號、industry＝'homestay'、platform＝booking_com/agoda/trip_com；去重以 platform_msg_id。
async function mirrorGuestToInbox(admin: Admin, userId: string, platform: string, m: InMsg) {
  const fromId = String(m.reservationId)
  const industry = 'homestay'
  const msgId = String(m.messageId)
  const createdAt = m.created || new Date().toISOString()
  const { data: ex } = await admin.from('cs_messages').select('id')
    .eq('user_id', userId).eq('platform', platform).eq('from_id', fromId).eq('platform_msg_id', msgId).maybeSingle()
  if (!ex) {
    await admin.from('cs_messages').insert({
      user_id: userId, industry, platform, from_id: fromId, from_name: m.guestName || null,
      message: m.content || '', reply: null, intent: 'ota-in', platform_msg_id: msgId, created_at: createdAt,
    })
  }
  const { data: cust } = await admin.from('cs_customers').select('id, message_count, name')
    .eq('user_id', userId).eq('platform', platform).eq('from_id', fromId).eq('industry', industry).maybeSingle()
  if (cust?.id) {
    await admin.from('cs_customers').update({
      name: cust.name || m.guestName || null, last_message_at: createdAt,
      message_count: (cust.message_count || 0) + (ex ? 0 : 1), updated_at: new Date().toISOString(),
    }).eq('id', cust.id)
  } else {
    await admin.from('cs_customers').insert({
      user_id: userId, platform, from_id: fromId, industry, name: m.guestName || null,
      stage: 'new', message_count: 1, first_seen_at: createdAt, last_message_at: createdAt,
    })
  }
}

// 把一個「對話的最後一則」鏡射到收件匣，讓已回覆對話也列出（HOST 最後＝已回覆、GUEST 最後＝未回覆）。
// cs_messages 去重以 platform_msg_id；cs_customers 的 last_message_at 只前進不後退。
async function mirrorConversationToInbox(admin: Admin, userId: string, platform: string, c: InConv) {
  const fromId = String(c.reservationId)
  const industry = 'homestay'
  const msgId = String(c.lastMessageId)
  const createdAt = c.lastAt || null
  const isGuest = String(c.lastSender || '').toUpperCase() === 'GUEST'
  const text = String(c.lastText || '').trim()

  const { data: ex } = await admin.from('cs_messages').select('id')
    .eq('user_id', userId).eq('platform', platform).eq('from_id', fromId).eq('platform_msg_id', msgId).maybeSingle()
  let inserted = false
  if (!ex) {
    const row = isGuest
      ? { message: text || '（訊息）', reply: null as string | null, intent: 'ota-in' }
      : { message: '', reply: text || '（已回覆）', intent: 'agent' }
    const { error } = await admin.from('cs_messages').insert({
      user_id: userId, industry, platform, from_id: fromId, from_name: c.guestName || null,
      platform_msg_id: msgId, created_at: createdAt || new Date().toISOString(), ...row,
    })
    if (!error) inserted = true
  }

  const { data: cust } = await admin.from('cs_customers').select('id, message_count, name, last_message_at')
    .eq('user_id', userId).eq('platform', platform).eq('from_id', fromId).eq('industry', industry).maybeSingle()
  if (cust?.id) {
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (!cust.name && c.guestName) patch.name = c.guestName
    if (inserted) patch.message_count = (cust.message_count || 0) + 1
    // last_message_at 只前進（createdAt 可能為空或較舊）
    if (createdAt && (!cust.last_message_at || createdAt > String(cust.last_message_at))) patch.last_message_at = createdAt
    await admin.from('cs_customers').update(patch).eq('id', cust.id)
  } else {
    const at = createdAt || new Date().toISOString()
    await admin.from('cs_customers').insert({
      user_id: userId, platform, from_id: fromId, industry, name: c.guestName || null,
      stage: 'new', message_count: 1, first_seen_at: at, last_message_at: at,
    })
  }
}

// 這個 OTA 對話是否有真人接管中（沿用 cs 的 isHandoffActive；以 平台:訂單號 當對話鍵）
async function isConversationHandoff(admin: Admin, userId: string, fromId: string, idleMinutes: number): Promise<boolean> {
  const { data } = await admin.from('cs_tickets').select('subject, created_at')
    .eq('user_id', userId).eq('from_id', fromId).in('status', ['open', 'in_progress'])
    .order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (!data) return false
  return isHandoffActive(data as { subject?: string | null; created_at: string }, idleMinutes)
}
