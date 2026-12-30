// POST /api/connector/cs/ingest — OTA 連接器客服入站。
// 連接器在使用者已登入的 OTA 後台（目前 Booking.com 收件匣）唯讀讀到客人訊息，送來這裡；
// 此端點對每則「客人（GUEST）新訊息」用現有 AI 回覆產生器擬一則草稿，存起來先給房東看，
// 不自動送出（出站之後另接，沿用客服 handoff 閘）。以裝置 Bearer token 驗證。
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBookingDevice } from '@/lib/connector/booking-auth'
import { generateCsReplyL2, type ChatMsg } from '@/lib/cs/csReply'
import { isHandoffActive, getHumanIdleMinutes } from '@/lib/cs/handoff'

interface InMsg {
  reservationId?: string; guestName?: string; messageId?: string
  content?: string; created?: string; sender?: string; replyNeeded?: boolean
}

type Admin = ReturnType<typeof createAdminClient>

// 付款類訊息安全句：只回收到、待專人核對，絕不自行確認入帳或金額
const PAYMENT_SAFE_REPLY = '已收到您的付款資訊，將轉請專人核對後再回覆您'
// 偵測客人訊息是否在通知「已付款／轉帳」等付款資訊（需人工核對，不可自動確認入帳）
function looksLikePayment(content: string): boolean {
  const s = (content || '')
  return /付款|已付|匯款|轉帳|轉賬|交易(參考)?(編號|號碼)|末(五|5)碼|帳號|入帳|已匯|支付|paid|payment|transfer|remit/i.test(s)
}

// 用訂單情境（以 OTA 單號對 bookings.platform_booking_id）補出房型/日期/人數供 AI 擬稿
async function bookingContext(admin: Admin, userId: string, reservationId?: string) {
  if (!reservationId) return null
  const { data } = await admin.from('bookings')
    .select('guest_name, check_in, check_out, num_guests, properties(name)')
    .eq('user_id', userId).eq('platform_booking_id', reservationId).limit(1).maybeSingle()
  return data as { guest_name?: string; check_in?: string; check_out?: string; num_guests?: number; properties?: { name?: string } | null } | null
}

function buildDraftSystemPrompt(
  ctx: Awaited<ReturnType<typeof bookingContext>>, guestName?: string,
): string {
  const lines = [
    '你是台灣民宿的客服，代表房東在 Booking.com 回覆住客訊息。',
    '用住客訊息的語言回覆（中文客用繁體中文、外國客用該語言或英文），語氣親切專業、簡潔。',
    '只根據已知資訊回答；不確定或需房東決定的事（價格、改期、特殊要求等），先禮貌說會再為他確認，不要亂編價格或房況。',
    '住客可能一次連續傳了多則訊息（下面以換行分隔）。請把它們當成一件事綜合理解，只回一則、聚焦在他真正要處理的事，不要逐句回。',
    '若訊息包含轉帳／交易編號／末五碼／金額或「已付款/已匯款」等付款資訊，視為住客通知已付款：只回覆「已收到您的付款資訊，將轉請專人核對後再回覆您」，不要自行確認入帳或金額，也不要再追問。',
  ]
  if (guestName) lines.push(`住客姓名：${guestName}`)
  if (ctx?.properties?.name) lines.push(`房型：${ctx.properties.name}`)
  if (ctx?.check_in) lines.push(`入住：${ctx.check_in} ~ ${ctx.check_out ?? ''}`)
  if (ctx?.num_guests) lines.push(`入住人數：${ctx.num_guests}`)
  lines.push('請直接輸出要回覆住客的訊息內容本身，不要加任何前後說明或標註。')
  return lines.join('\n')
}

export async function POST(req: NextRequest) {
  const auth = await requireBookingDevice(req)
  if (auth.res || !auth.device) return auth.res ?? NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const userId = auth.device.userId

  const body = await req.json().catch(() => ({}))
  const platform: string = typeof body?.platform === 'string' ? body.platform : 'booking_com'
  const messages: InMsg[] = Array.isArray(body?.messages) ? body.messages : []
  const replied: string[] = Array.isArray(body?.replied) ? body.replied.filter((x: unknown) => typeof x === 'string').slice(0, 300) : []
  if (messages.length === 0 && replied.length === 0) return NextResponse.json({ error: '沒有訊息' }, { status: 400 })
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

  for (const m of messages) {
    const tr = { res: m.reservationId, sender: m.sender, clen: (m.content || '').length, action: '' }
    trace.push(tr)
    // 未回覆以 Booking 的 isReplyNeeded 為準：客人(GUEST)訊息、或連接器標記需回覆者都建卡片
    if (!m?.messageId) { result.skipped++; tr.action = 'skip-no-msgid'; continue }
    if (m.sender !== 'GUEST' && !m.replyNeeded) { result.skipped++; tr.action = 'skip-not-guest'; continue }
    // 必須有訂單號才建草稿：無訂單號無法辨識是誰、也無法經連接器回覆（跳過避免無名草稿）
    if (!m.reservationId) { result.skipped++; tr.action = 'skip-no-res'; continue }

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

    // 擬草稿（把整串合併內容交給 AI，只回一則）。
    // 只有客人(GUEST)的最後訊息才擬稿；若是我方最後發言但 Booking 仍判需回覆，
    // 先建卡片讓房東看到（草稿留空，開啟對話後會以完整訊息串重擬），避免對自己的訊息亂回。
    let draft: string | null = null, provider: string | null = null
    const isPayment = m.sender === 'GUEST' && looksLikePayment(m.content || '')
    if (m.sender === 'GUEST' && (m.content || '').trim()) {
      if (isPayment) {
        // 付款類：用固定安全句（只告知已收到、將轉人工核對），不交給 AI 自由發揮（避免誤確認入帳）
        draft = PAYMENT_SAFE_REPLY; provider = 'rule:payment'
      } else {
        try {
          const ctx = await bookingContext(admin, userId, m.reservationId)
          const system = buildDraftSystemPrompt(ctx, m.guestName)
          const r = await generateCsReplyL2(system, [{ role: 'user', content: m.content || '' }] as ChatMsg[])
          if (r) { draft = r.reply; provider = r.provider }
        } catch (e) { result.errors.push(`${m.messageId}: draft ${String(e)}`) }
      }
    }

    // 自動送決策：開啟自動送 且 有草稿 且「該對話沒有真人接管中」→ 排入出站佇列（to_send）；否則草稿（new）
    // 付款類也會自動送，但送的是固定安全句（告知已收到、將轉人工核對），不確認入帳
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

// 這個 OTA 對話是否有真人接管中（沿用 cs 的 isHandoffActive；以 平台:訂單號 當對話鍵）
async function isConversationHandoff(admin: Admin, userId: string, fromId: string, idleMinutes: number): Promise<boolean> {
  const { data } = await admin.from('cs_tickets').select('subject, created_at')
    .eq('user_id', userId).eq('from_id', fromId).in('status', ['open', 'in_progress'])
    .order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (!data) return false
  return isHandoffActive(data as { subject?: string | null; created_at: string }, idleMinutes)
}
