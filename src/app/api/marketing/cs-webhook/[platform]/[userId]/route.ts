/**
 * POST /api/marketing/cs-webhook/[platform]/[userId]
 * 用戶專屬客服 Webhook 接收端點（從 Supabase 讀取 API 憑證）
 *
 * 使用 service role key 繞過 RLS，因為 webhook 來自外部平台（無用戶 session）
 * AI 直接在此呼叫，不轉發至 cs-chat（cs-chat 需要 session auth）
 */
import { trackLineGroupEvent } from '@/lib/marketing/line-groups'
import { fireGroupNotify } from '@/lib/marketing/group-notify'
import { reserveContextForCs } from '@/lib/reserve/cs-context'
import { loadChannelCredentials } from '@/lib/channels/resolve'
import { NextRequest, NextResponse } from 'next/server'
import { tryEmployeeBind } from '@/lib/hr/channel-bind'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { chainText } from '@/lib/ai/proxy-fallback'
import { generateText, type LanguageModel } from 'ai'
import { buildDeterministicQuote } from '@/lib/cs/quote'
import { buildBookingModuleQuote } from '@/lib/cs/booking-quote'
import { formatPricingForAI, queryJsonPricing, type PricingConfig } from '@/lib/cs/pricing'
import { isSheetSource, queryGoogleSheet, type SheetConfig, type SheetQueryOpts } from '@/lib/cs/sheet-lookup'
import { buildBookingSystemPrompt, BOOKING_HUMAN_CONFIRM_NOTICE, type BookingFlowDef } from '@/lib/cs/booking-prompt'
import { sendTicketNotification, type NotifyWebhook } from '@/lib/cs/ticket-notify'
import { buildSellSection, type CsCustomerRow } from '@/lib/cs/sell-section'
import { buildCrmSection } from '@/lib/crm/cs-context'
import { parseSentRef, recordSentRef, type SentRef } from '@/lib/cs/sent-refs'
import { queryBnbCheckin, checkBeforeCheckin, PASSWORD_READY_MARKER, queryBookingByGuestName, queryBookingByPhone, noDataFoundSuffix, NAME_VERIFY_ASK_RE, CHECKIN_INTENT_ASK, wrapUnknownIntentResult, wrapImageDerivedResultForConfirm, looksLikeGuestName, isAffirmativeReply, detectBookingPlatform, stripPlatformMention, orderLookupAltMethods, platformReplyGuidance } from '@/lib/cs/checkin-lookup'
import { detectMessageLanguage } from '@/lib/marketing/lang'
import { upsertProspectOrgs } from '@/lib/marketing/prospect-store'
import { getCsEntitlements } from '@/lib/cs/entitlements'
import { commitCsRoomBooking, getCsBookingMode, getOfficialBookingUrl, buildReferInstruction, buildReferStandingRule, ROOM_BOOKING_TEXT_RE, type CsBookingMode } from '@/lib/cs/booking-commit'
import { generateCsReplyL2, generateCsReplyL3, generateCsReplySearch, IMAGE_DOWNGRADE_REPLY, notifyOwnerUpgradeNudge } from '@/lib/cs/csReply'
import { findLatestPendingApproval, parseApprovalCallback, resumeRunAfterApproval } from '@/lib/agents/approvals'
import type { CsFormField, CsFormNotifyTarget, CsFormPricingRule } from '@/app/api/marketing/cs-forms/route'
import { formatFormSubmission, notifyFormSubmission } from '@/lib/cs/formNotify'
import { isFormAvailableToday } from '@/lib/cs/formSchedule'
import { resolveTodaySubmission, verifyRoomCheckedInToday } from '@/lib/cs/formSubmitGuard'
import { HUMAN_AGENT_TAG } from '@/lib/cs/send'
import { isHandoffActive, getHumanIdleMinutes, getOpenOnsiteIssues } from '@/lib/cs/handoff'
import { notifyUserMobile } from '@/lib/push/expo'
import { createAdminClient } from '@/lib/supabase/admin'
import { issueCsGiftCode, formatCsGiftMessage } from '@/lib/esim/cs-gift'
import { getVerifiedStayNights, countGuestStays, type VerifiedStay } from '@/lib/cs/stay-nights'
import { dataOwnerOf, loadCompanyProfile } from '@/lib/company/profile'

// Agent 核准請求走這個 webhook 通知老闆自己的 LINE（見 src/lib/agents/notify.ts），
// 老闆用同一個 LINE 帳號回覆時走這裡辨識，不會被當成一般客服訊息處理。
//
// 注意：只做「完整訊息＝關鍵字」的精確比對，不做 startsWith 前綴比對。
// 「好」「可以」「OK」這類極常見的中文口頭禪常常只是句子開頭（例如「好，我再想想」
// 「可以先不要嗎」），若用前綴比對會被誤判成核准/拒絕，直接執行掉真的會送出的動作
// （發客戶訊息、開 PR、改帳務）。老闆若有待核准項目卻傳來不是完整關鍵字的訊息，
// 一律歸類為 feedback（原樣記錄供 Agent 參考），不會自動核准或拒絕。
const AGENT_APPROVE_KEYWORDS = ['核准', '通過', '同意', 'ok', 'okay', 'approve', 'approved', 'yes', '好', '好的', '可以', '👍', '✅']
const AGENT_REJECT_KEYWORDS = ['拒絕', '不行', '不同意', 'no', 'reject', 'rejected', '不可以', '❌']

// 去除常見句尾標點（。！.!～~）後再比對，讓「同意。」「OK!」也算精確符合
function normalizeApprovalText(text: string): string {
  return text.trim().toLowerCase().replace(/[。！!.～~\s]+$/g, '')
}

function detectAgentApprovalOutcome(text: string): 'approved' | 'rejected' | 'feedback' {
  const normalized = normalizeApprovalText(text)
  if (AGENT_APPROVE_KEYWORDS.some(kw => normalized === kw.toLowerCase())) return 'approved'
  if (AGENT_REJECT_KEYWORDS.some(kw => normalized === kw.toLowerCase())) return 'rejected'
  return 'feedback'
}

// ── Supabase service role client ───────────────────────────────────────────────
function getServiceClient() {
  return createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

// LINE 省額度：暫存「AI 未使用」的 reply token 供收件匣 1 分鐘內免費回覆；
// token 為空字串代表 AI 已用掉 → 清除。表未建立時靜默略過（自動 fallback Push）。
async function persistLineReplyToken(userId: string, platform: string, fromId: string, replyToken: string) {
  if (platform !== 'line' && platform !== 'line-oa') return
  try {
    const sb = getServiceClient()
    if (!replyToken) {
      await sb.from('cs_reply_tokens').delete()
        .eq('user_id', userId).eq('platform', platform).eq('from_id', fromId)
    } else {
      await sb.from('cs_reply_tokens').upsert(
        { user_id: userId, platform, from_id: fromId, reply_token: replyToken, created_at: new Date().toISOString() },
        { onConflict: 'user_id,platform,from_id' }
      )
    }
  } catch { /* 表可能尚未建立，不中斷主流程 */ }
}

// ── 業務顧問 / 客戶認識 / 問價次數 ────────────────────────────────────────────────
const PRICE_RE = /價格|價錢|價位|多少錢|費用|報價|怎麼算|多少|預算|划算|便宜|折扣|優惠|price|cost|how much|rate|quote|budget|discount/i

// ── Load credentials from DB ──────────────────────────────────────────────────
// 公司「官方帳號」中指定給客服的帳號優先，未設定時沿用 social_platform_credentials
async function loadCredentials(userId: string, platform: string): Promise<Record<string, string>> {
  return loadChannelCredentials(userId, platform, 'cs')
}

// ── Conversation history ───────────────────────────────────────────────────────
export type HistoryMsg = { role: 'user' | 'assistant'; content: string }

// gapNote 提示 AI 這通訊息與上一則客人訊息間隔多久：間隔久（新的一輪對話）可以正常
// 重新問候；間隔短（同一輪對話進行中）則要接續上一則問題，不能重新問候或重新列選單。
// 沒有這個提示時，AI 只能靠訊息內容自行判斷，容易誤判成需要重新開始。
const CONVERSATION_GAP_HOURS = 3

async function loadHistory(userId: string, customerId: string): Promise<{ history: HistoryMsg[]; gapNote: string }> {
  const supabase = getServiceClient()
  const { data, error } = await supabase
    .from('cs_conversations')
    .select('history, updated_at')
    .eq('user_id', userId)
    .eq('customer_id', customerId)
    .single()
  // PGRST116 = no row found，正常情況（新客人）；其他錯誤代表對話記憶讀取失敗，
  // 若靜默吞掉，AI 會誤以為每次都是全新對話、完全沒有上下文，務必記錄。
  if (error && error.code !== 'PGRST116') console.error('[cs-webhook] loadHistory failed:', error)
  const history = (data?.history as HistoryMsg[]) ?? []

  let gapNote = ''
  if (history.length && data?.updated_at) {
    const hoursSince = (Date.now() - new Date(data.updated_at).getTime()) / 3_600_000
    gapNote = hoursSince >= CONVERSATION_GAP_HOURS
      ? `距離客人上一則訊息已經過了約 ${Math.round(hoursSince)} 小時，可視為新的一輪對話：請簡短重新問候並確認需求，不必假設客人還記得先前的流程進度。`
      : '這是同一輪對話的延續：客人剛剛的回覆通常是在回答你上一則問的問題，請直接接續判斷並回答下一步，不要重新問候或重新列出主選單。'
  }

  return { history, gapNote }
}

async function saveHistory(userId: string, customerId: string, history: HistoryMsg[]) {
  const supabase = getServiceClient()
  const { error } = await supabase
    .from('cs_conversations')
    .upsert(
      { user_id: userId, customer_id: customerId, history: history.slice(-60), updated_at: new Date().toISOString() },
      { onConflict: 'user_id,customer_id' }
    )
  if (error) console.error('[cs-webhook] saveHistory failed:', error)
}

// 平台 webhook（尤其 LINE）在我們回應太慢或網路重試時會重送同一個事件；沒有防重會
// 讓同一句客人訊息被回覆兩次（甚至兩次答案還不一樣，因為 LLM 生成本身非決定性）。
// 用 (platform, event_id) 當唯一鍵搶插入：搶到的人繼續處理，搶不到（重複）就跳過。
async function isDuplicateEvent(platform: string, eventId: string): Promise<boolean> {
  if (!eventId) return false
  const { error } = await getServiceClient().from('cs_processed_events').insert({ platform, event_id: eventId })
  if (!error) return false
  if (error.code === '23505') return true  // 違反唯一鍵 → 確定是重複事件
  // 其他錯誤（網路、表格問題）一律當作沒重複，寧可偶爾重覆回覆，也不能因此漏回客人的訊息
  console.error('[cs-webhook] isDuplicateEvent insert failed:', error)
  return false
}

// 同一位客人連發兩則訊息時，LINE 會分成兩個 webhook 請求幾乎同時打進來，兩邊各自
// loadHistory 都看不到對方那則，AI 只能對著「上一則 AI 訊息」回答——真實案例：客人連發
// 「悠遊付已經轉帳，麻煩確認」「需要截圖嗎？」，後者被拿去接上一則停車回覆，AI 回「不用
// 截圖，告訴我們車牌號碼即可」；且兩邊最後 saveHistory 互相覆蓋，其中一輪對話直接遺失。
// 借用 cs_processed_events 的唯一鍵當每位客人的互斥鎖：一次只處理一則，後到的等前一則
// 回完、存好歷史，再重新讀取歷史處理。鎖超過 90 秒視為殘留（函式中途掛掉）直接搶走；
// 等超過 25 秒就放棄等待照常處理，寧可少了上下文，也不能讓 reply token 過期漏回客人。
const CUSTOMER_LOCK_PLATFORM = 'customer-lock'
async function acquireCustomerLock(userId: string, customerId: string): Promise<() => Promise<void>> {
  const supabase = getServiceClient()
  const key = `${userId}:${customerId}`
  const release = async () => {
    await supabase.from('cs_processed_events').delete().eq('platform', CUSTOMER_LOCK_PLATFORM).eq('event_id', key)
  }
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    const { error } = await supabase.from('cs_processed_events').insert({ platform: CUSTOMER_LOCK_PLATFORM, event_id: key })
    if (!error) return release
    if (error.code !== '23505') {
      console.error('[cs-webhook] acquireCustomerLock insert failed:', error)
      return async () => {}
    }
    await supabase.from('cs_processed_events').delete()
      .eq('platform', CUSTOMER_LOCK_PLATFORM).eq('event_id', key)
      .lt('created_at', new Date(Date.now() - 90_000).toISOString())
    await new Promise(r => setTimeout(r, 700))
  }
  console.error('[cs-webhook] acquireCustomerLock timed out:', key)
  return async () => {}
}

// ── 一般意圖分類（沒有命中任何已知情境時的兜底分類）───────────────────────
// 手動模式切換、人工客服、退換貨、圖片降級等「已知情境」在各自的判斷分支已經確定
// 屬於哪一類，直接把寫死的字串當 intent 存，不需要另外呼叫 AI；只有一般 AI 回覆
// 這條預設路徑（沒有命中任何已知情境）才需要這支輕量分類器兜底判斷客人這則訊息
// 屬於哪種大類，讓「熱點問題統計」之類的分析功能未來能用真實客人訊息統計，而不是
// 每多一種情境就要多寫一條規則。
const GENERAL_INTENT_CATEGORIES = ['諮詢/詢問', '客訴/抱怨', '購買/下單意願', '售後服務', '閒聊/其他'] as const

async function classifyGeneralIntent(text: string): Promise<string> {
  const geminiKey = process.env.GOOGLE_AI_API_KEY
  if (!geminiKey || !text.trim()) return '其他'
  try {
    const google = createGoogleGenerativeAI({ apiKey: geminiKey })
    const { text: reply } = await generateText({
      model: google('gemini-3.1-flash-lite'),
      messages: [{
        role: 'user',
        content: `客人傳送的客服訊息：「${text.slice(0, 500)}」\n\n請判斷這則訊息最符合下列哪一種分類：${GENERAL_INTENT_CATEGORIES.join('、')}。只回傳分類名稱，不要有其他文字。`,
      }],
    })
    return GENERAL_INTENT_CATEGORIES.find(c => reply.includes(c)) ?? '其他'
  } catch {
    return '其他'
  }
}

// 客人近 30 天被分類為「客訴/抱怨」的訊息數（不含這一則；這一則的分類在回覆後才寫入）
async function countPriorComplaints(userId: string, platform: string, customerId: string): Promise<number> {
  try {
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString()
    const { count } = await getServiceClient().from('cs_messages').select('id', { count: 'exact', head: true })
      .eq('user_id', userId).eq('platform', platform).eq('from_id', customerId).eq('intent', '客訴/抱怨').gte('created_at', since)
    return count ?? 0
  } catch { return 0 }
}

// ── Persist a customer turn to cs_messages (powers the dashboard metrics) ─────
// 客人訊息在原平台的 id／LINE quoteToken：收件匣「回覆這則訊息」時用來引用原訊息
interface MsgRef { id?: string; quoteToken?: string }
const msgRefCols = (ref?: MsgRef) => ({
  ...(ref?.id ? { platform_msg_id: ref.id } : {}),
  ...(ref?.quoteToken ? { quote_token: ref.quoteToken } : {}),
})

async function logCsMessage(userId: string, platform: string, customerId: string, industry: string, message: string, reply: string, fromName?: string, intent?: string | null, ref?: MsgRef) {
  try {
    await getServiceClient().from('cs_messages').insert({
      user_id: userId, industry, platform, from_id: customerId, from_name: fromName ?? null, message, reply,
      ...(intent ? { intent } : {}),
      ...(message ? msgRefCols(ref) : {}),
    })
    // 當有真實客戶訊息進入時，即時推播給該商家的手機 APP
    if (message && message.trim()) {
      const displayName = fromName?.trim() || customerId
      notifyUserMobile(userId, {
        title: `【${displayName} (${platform.toUpperCase()})】`,
        body: message.trim().slice(0, 100),
        data: { platform, from_id: customerId },
      }).catch(() => {})
    }
  } catch { /* metrics logging must never break the reply flow */ }
}

// 客人傳的圖片：存到私有 bucket，另寫一列 cs_messages（intent='image'、image_path），收件匣據此顯示圖片。
// 過去只把圖片丟給 AI 辨識、訊息存空字串，收件匣完全看不到客人傳了什麼，員工得回 LINE 才看得到。
const CS_MEDIA_BUCKET = 'cs-media'
function saveInboundImage(
  userId: string, platform: string, customerId: string, industry: string,
  buf: Buffer, mime: string, fromName?: string, ref?: MsgRef,
): void {
  const at = new Date().toISOString()  // 早於 AI 回覆那一列，收件匣排序在回覆之前
  void (async () => {
    try {
      const sb = getServiceClient()
      const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : 'jpg'
      const path = `${userId}/${customerId.replace(/[^\w-]/g, '_')}/${Date.now()}-${crypto.randomUUID()}.${ext}`
      let { error } = await sb.storage.from(CS_MEDIA_BUCKET).upload(path, buf, { contentType: mime })
      if (error && /not found/i.test(error.message)) {
        await sb.storage.createBucket(CS_MEDIA_BUCKET, { public: false })
        ;({ error } = await sb.storage.from(CS_MEDIA_BUCKET).upload(path, buf, { contentType: mime }))
      }
      if (error) return
      await sb.from('cs_messages').insert({
        user_id: userId, industry, platform, from_id: customerId, from_name: fromName ?? null,
        message: '【圖片】', reply: '', intent: 'image', image_path: path, created_at: at, ...msgRefCols(ref),
      })
    } catch { /* 存圖失敗不影響回覆 */ }
  })()
}

// LINE 的 userId（U + 32 hex）在畫面上完全看不出是誰，call 一次 Profile API 換顯示名稱與語言環境。
// 先查 cs_customers 與 cs_messages 有沒有存過這個客人的名字與語言，省下重複呼叫 LINE API。
interface LineProfileInfo {
  displayName?: string
  language?: string
}

async function resolveLineUserProfile(userId: string, customerId: string, token: string, industry = ''): Promise<LineProfileInfo> {
  let displayName: string | undefined
  let language: string | undefined

  try {
    const { data: cust } = await getServiceClient()
      .from('cs_customers').select('name, facts')
      .eq('user_id', userId).eq('platform', 'line').eq('from_id', customerId)
      .maybeSingle()
    if (cust?.name) displayName = cust.name as string
    const f = (cust?.facts ?? null) as Record<string, unknown> | null
    if (f?.clientLanguage) language = String(f.clientLanguage)
    if (displayName && language) return { displayName, language }
  } catch { /* 表可能尚未建立 */ }

  if (!displayName) {
    try {
      const { data } = await getServiceClient()
        .from('cs_messages').select('from_name')
        .eq('user_id', userId).eq('platform', 'line').eq('from_id', customerId)
        .not('from_name', 'is', null)
        .order('created_at', { ascending: false }).limit(1).maybeSingle()
      if (data?.from_name) displayName = data.from_name as string
    } catch { /* 表可能尚未建立，往下改用 API 查詢 */ }
  }

  try {
    const res = await fetch(`https://api.line.me/v2/bot/profile/${customerId}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    })
    if (res.ok) {
      const d = await res.json()
      if (d.displayName) displayName = d.displayName
      if (d.language) {
        language = d.language
        void saveConfirmedFacts(userId, 'line', customerId, industry, { clientLanguage: d.language })
      }
    }
  } catch { return { displayName, language } }

  return { displayName, language }
}

async function resolveLineDisplayName(userId: string, customerId: string, token: string): Promise<string | undefined> {
  const p = await resolveLineUserProfile(userId, customerId, token)
  return p.displayName
}

// 客人加入（或重新加入）LINE 官方帳號好友：還沒傳訊息也要出現在收件匣名單最上面。
// 真實案例：客人剛加好友，收件匣名單看不到，每次都要用搜尋才找得到（LINE follow 事件原本直接略過）。
async function recordLineFollow(userId: string, platform: string, customerId: string, token: string, industry: string): Promise<void> {
  const now = new Date().toISOString()
  const name = token ? await resolveLineDisplayName(userId, customerId, token) : undefined
  const sb = getServiceClient()
  const { data: existing } = await sb.from('cs_customers').select('id, name')
    .eq('user_id', userId).eq('platform', platform).eq('from_id', customerId).eq('industry', industry).maybeSingle()
  if (existing) {
    await sb.from('cs_customers').update({ last_message_at: now, updated_at: now, ...(existing.name ? {} : name ? { name } : {}) })
      .eq('id', existing.id)
  } else {
    await sb.from('cs_customers').insert({
      user_id: userId, platform, from_id: customerId, industry, name: name ?? null,
      stage: 'new', message_count: 0, last_message_at: now, updated_at: now,
    })
  }
}

// Atomic fixed-window rate check via the DB. Fails open so an un-applied migration
// (or a transient DB error) never silences the bot.
async function checkRateLimit(bucket: string, limit: number, windowSec: number): Promise<boolean> {
  try {
    const { data, error } = await getServiceClient().rpc('check_cs_rate_limit', {
      p_bucket: bucket, p_limit: limit, p_window_seconds: windowSec,
    })
    if (error) return true
    return data !== false
  } catch {
    return true
  }
}

// Customer asking to talk to a real person
const HUMAN_ESCALATION_RE = /人工客服|真人客服|轉人工|轉真人|要真人|找真人|真人幫|人工幫|真人接|人工接|找客服|要客服|人工服務|真人服務|專人/
// 退換貨/退款：沒有任何方案支援 AI 自動執行，一律轉人工（L3 決策）。
// 但「退款」這個字本身也會出現在單純問政策的問句裡（例如「取消政策是要多久前
// 取消才能退款」），這種客人只是想知道規則、不是要立刻辦退款，卻被當成退款請求
// 直接轉真人，AI 完全沒回答到問題——要求真的採取行動（我要退/幫我退/申請退款）
// 才轉人工，單純問政策/規則/流程的問句讓 AI 照常回答（知識庫有寫就照答，沒寫就
// 誠實說不確定並建議聯繫客服，不會答錯，只是不會被錯誤攔截成一句罐頭回覆）。
const REFUND_RE = /退款|退費|退貨|取消訂單|refund|cancel.*order/i
const REFUND_ACTION_RE = /我要(退|取消)|幫我(退|取消)|申請退款|要求退款|請(幫我)?退款|退我|退錢給我|要取消(我的)?訂單|想取消(我的)?訂單|麻煩取消/i
// 真實案例：客人問「如天候因素船隻不能成行，請問可否退款？」——這是問「假設某種情況
// 發生，退款政策是什麼」，不是真的要求退款，但原本的規則只認「政策/規定/退款方式」
// 這類明確字眼，沒涵蓋「如果/若/萬一 + 某條件 + 可否/能否退款」這種很常見的假設性
// 問法，導致被誤判成真的要退款、觸發永久轉真人；轉真人後沒有任何自動恢復機制，
// 客人接下來好幾天的訊息全部石沉大海（見下方 hasOpenHandoff 的逾時安全閥修正）。
// 新增「如果/若/萬一/假如 ... 退/取消」與「可否/能否/是否 ... 退」這類假設語氣，
// 讓知識庫本來就寫好的退款政策（例如「若因風浪封島，會提早通知並全額退款」）能
// 直接照常回答，不用轉真人。
const REFUND_POLICY_RE = /政策|規定|規則|辦法|退款(方式|流程|條件)|取消(方式|流程|條件)|多久.{0,4}(前|之前)|幾天前|如何.{0,6}(取消|退)|怎麼.{0,6}(取消|退)|(如果|若|萬一|假如).{0,20}(退|取消)|可否.{0,4}退|能否.{0,4}退|是否.{0,4}(可退|能退|退款)/i
// 免費層客訴偵測：AI 照常回覆，但額外通知老闆有升級空間
const COMPLAINT_RE = /投訴|抱怨|complaint/i
// 需要即時網路資訊（天氣、附近景點、路況等知識庫不會有的即時資料）僅 PRO+ 觸發搜尋分支
// 真實案例：客人問「有推薦的當地特產嗎？比如鴨賞之類的」完全沒有落入下面任何一個字，
// 搜尋分支沒被觸發，AI 只能誠實說系統資料沒有，沒有機會用網路搜尋幫客人找當地美食／
// 伴手禮這類知識庫本來就不會有、但客人很常問的在地資訊。
const SEARCH_RE = /天氣|氣溫|下雨|附近|景點|怎麼走|路況|交通|開了嗎|營業中嗎|特產|名產|伴手禮|美食|小吃|好吃|好玩|必吃|必買|必去|哪裡(買|吃|玩)|weather|nearby|traffic/i

// 接管窗口規則見 src/lib/cs/handoff.ts：員工回覆／打字後閒置超過設定分鐘數、或客人要求真人／
// 手動暫停超過 2 小時，AI 自動恢復回覆。工單本身仍維持 open，員工隨時可再接手。
// Is there an unresolved human-handoff ticket for this customer? (→ stop auto-replying)
async function hasOpenHandoff(userId: string, customerId: string): Promise<boolean> {
  try {
    const { data } = await getServiceClient()
      .from('cs_tickets')
      .select('id, subject, created_at')
      .eq('user_id', userId)
      .eq('from_id', customerId)
      .eq('intent', '人工客服請求')
      .in('status', ['open', 'in_progress'])
      .order('created_at', { ascending: false })
      .limit(1)
    const ticket = data?.[0]
    if (!ticket) return false
    return isHandoffActive(ticket as { subject: string | null; created_at: string }, await getHumanIdleMinutes(getServiceClient(), userId))
  } catch {
    return false  // fail open — never let a check error mute the bot for everyone
  }
}

// ── 專員訂單通知（LINE OA push；LINE Notify 已停用，改用個人 LINE 加 OA）─────────
// LINE OA push（主動推播，非 reply）
async function pushLine(to: string, text: string, token: string) {
  await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to, messages: [{ type: 'text', text }] }),
  })
}

// 通知名單存於 cs_data_sources(type='notify_line').config.recipients: LINE userId[]
async function getNotifyLineRecipients(userId: string): Promise<string[]> {
  try {
    const { data } = await getServiceClient()
      .from('cs_data_sources').select('config')
      .eq('user_id', userId).eq('type', 'notify_line').maybeSingle()
    const r = (data?.config as { recipients?: string[] } | null)?.recipients
    return Array.isArray(r) ? r : []
  } catch { return [] }
}

async function setNotifyLineRecipients(userId: string, recipients: string[], industry: string): Promise<void> {
  const sb = getServiceClient()
  const { data } = await sb.from('cs_data_sources').select('id')
    .eq('user_id', userId).eq('type', 'notify_line').maybeSingle()
  if (data?.id) {
    await sb.from('cs_data_sources').update({ config: { recipients } }).eq('id', data.id)
  } else {
    await sb.from('cs_data_sources').insert({
      user_id: userId, type: 'notify_line', name: '訂單通知專員', industry, enabled: true,
      config: { recipients },
    })
  }
}

// 工作台「工單通知設定」（unit_data[12].notifyWebhooks，LINE Messaging API / Telegram
// Bot / Webhook 三選多）——過去只有工作台「測試」分頁的模擬對談會呼叫到（cs-chat/route.ts
// 的 dispatchHandoffTicket），真實客人在這支路由觸發的工單完全沒有串接，商家設定了
// Telegram/Webhook 通知也永遠收不到。這裡補上同一套發送邏輯，跟下面的 notifyStaffOrder
// （LINE OA 綁定專員清單，另一套獨立機制）並存，兩邊都會通知。
const NOTIFY_PLATFORM_LABELS: Record<string, string> = {
  line: 'LINE', 'line-oa': 'LINE', whatsapp: 'WhatsApp', 'whatsapp-biz': 'WhatsApp',
  'whatsapp-personal': 'WhatsApp', telegram: 'Telegram', zalo: 'Zalo', 'zalo-oa': 'Zalo', wechat: 'WeChat',
}

// 真實案例：專員收到 Telegram/LINE 工單通知，訊息裡完全沒說是哪位客人（只有訊息內容），
// 專員不知道要去哪裡找這位客人，Telegram 上直接回覆也不會送到客人的 LINE（單向通知，
// 不是雙向橋接）。這裡在每則通知都補上「客人是誰（平台＋ID/大名）」＋「點此直接開啟
// 對話回覆」的深連結（開到工作台收件匣、自動選取這位客人），專員點了就能用工作台
// 真的回覆客人，不用自己在清單裡大海撈針，也不會誤以為在 Telegram 回覆就會送到客人手上。
function dispatchTicketNotify(
  notifyWebhooks: NotifyWebhook[],
  info: { platform: string; customerId: string; industry: string; fromName?: string },
  body: string,
): void {
  if (!notifyWebhooks?.length) return
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? ''
  const platLabel = NOTIFY_PLATFORM_LABELS[info.platform] ?? info.platform
  const who = info.fromName?.trim() ? `${info.fromName.trim()}（${platLabel}）` : `${platLabel} 客人（${info.customerId}）`
  const link = `${appUrl}/cs/inbox?industry=${encodeURIComponent(info.industry)}&platform=${encodeURIComponent(info.platform)}&to=${encodeURIComponent(info.customerId)}`
  const text = `${body}\n\n客人：${who}\n點此直接回覆客人：${link}`
  const escapedBody = body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const escapedWho = who.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const safeLink = link.replace(/&/g, '&amp;')
  const telegramHtml = `${escapedBody}\n\n👤 客人：${escapedWho}\n👉 <a href="${safeLink}">點此直接回覆客人</a>`
  void sendTicketNotification(notifyWebhooks, {
    text,
    telegramHtml,
    telegramReplyMarkup: { inline_keyboard: [[{ text: '💬 點此開啟對話回覆', url: link }]] },
  })
}

// 六種工單過去大多只把原始觸發訊息或一句固定罐頭文字（例如「客人要求人工客服」）當
// description，完全沒說明「為什麼」——員工打開工單還是得自己回頭翻對話紀錄才知道
// 客人到底在氣什麼、要什麼。這裡用一次便宜的 LLM 呼叫，讀完整段對話脈絡（不只最後
// 一則訊息）生成一段給員工看的摘要；人工客服請求這一類尤其要講清楚「客人為什麼想
// 找真人」。只回傳摘要本身，呼叫端會自己把原始內容/引言接在摘要後面保留佐證，不能
// 只靠這段摘要——摘要是給員工快速掃過用，原始逐字內容才是最終依據。
async function summarizeTicketReason(kind: string, history: HistoryMsg[], message: string): Promise<string> {
  try {
    const geminiKey = process.env.GOOGLE_AI_API_KEY
    if (!geminiKey) return ''
    const google = createGoogleGenerativeAI({ apiKey: geminiKey })
    const convo = [...history.slice(-20), { role: 'user' as const, content: message }]
      .map(m => `${m.role === 'user' ? '客人' : 'AI'}：${m.content}`).join('\n')
    const { text } = await generateText({
      model: google('gemini-3.1-flash-lite'),
      messages: [{
        role: 'user',
        content: `你是客服系統的內部工具，負責幫員工把對話整理成工單摘要。情境類型：${kind}。\n\n完整對話：\n${convo.slice(-4000)}\n\n請用 2-4 句繁體中文摘要，講清楚客人具體想要什麼、為什麼（如果是要求真人客服或退換貨/退款，一定要說明客人不滿或需要協助的具體原因）；只描述對話中真的出現的內容，絕對不要猜測或編造沒提到的資訊。只輸出摘要本身，不要加前綴或標題。`,
      }],
    })
    return text.trim()
  } catch {
    return ''
  }
}

// 訂單確認 → 用租戶自己的 LINE OA push 通知已綁定的專員
async function notifyStaffOrder(userId: string, orderDetail: string): Promise<void> {
  try {
    const recipients = await getNotifyLineRecipients(userId)
    if (!recipients.length) return
    const token = (await loadCredentials(userId, 'line')).line_channel_access_token
      || (await loadCredentials(userId, 'line-oa')).line_channel_access_token || ''
    if (!token) return
    const msg = `🔔 有新訂單已確認，請盡快跟進：\n\n${orderDetail.slice(0, 900)}`
    await Promise.all(recipients.map(to => pushLine(to, msg, token).catch(() => {})))
  } catch { /* 不中斷主流程 */ }
}

// Customer confirming a completed booking. Fires only when the previous assistant
// turn was the booking-confirmation list (from detectBookingCompletion) and the
// customer's reply is affirmative — mirrors the "以上資訊是否正確？" → 客人確認 flow.
const ORDER_CONFIRM_MARKER_RE = /以上資訊是否正確|預訂確認/
const ORDER_CONFIRM_RE = /正確|沒錯|沒問題|是的|對了|確認|可以|好的|好喔|^好$|^對$|ok|okay|yes/i
const ORDER_DENY_RE = /不對|不正確|錯了|有錯|不要|取消|等等|先不|不用|修改|改一下|再想|不是/

function isOrderConfirmReply(history: HistoryMsg[], text: string): boolean {
  const lastAssistant = [...history].reverse().find(m => m.role === 'assistant')?.content ?? ''
  return ORDER_CONFIRM_MARKER_RE.test(lastAssistant) && !ORDER_DENY_RE.test(text) && ORDER_CONFIRM_RE.test(text)
}

// 真實案例：客人整段訂房完全是自由對話談成的（商家自訂了 systemPrompt，等於
// buildBookingSystemPrompt 那套「所有預訂步驟已完成」的結構化偵測跟著失效），
// AI 問完匯款帳號末五碼、客人回覆一串數字後，AI 說「您的訂房已處理完成」，
// 但系統完全沒有建立任何工單或訂單紀錄——客人事後想查訂單號碼，系統當然查無
// 資料，只能不斷循環要求換方式查詢。「AI 剛問完匯款末五碼、客人回一串數字」
// 是金流確認的強訊號，不管前面的訂房走的是哪一套流程，都直接建工單通知管家
// 核對並手動建立訂單，不能讓已經付款的客人查無憑據。
const PAYMENT_SUFFIX_ASK_RE = /末五碼|後五碼|末三碼|末3碼|帳號後五碼|轉帳帳號後/
const PAYMENT_SUFFIX_REPLY_RE = /^\D{0,6}\d{3,6}\D{0,6}$/

// 真實案例：客人不是被動回覆「末五碼」問句，而是主動用一整句話回報匯款（「我已於
// 2026/08/28 從彰化銀行帳戶後五碼 42600，轉帳 $2,000 給您囉！」），這種完整句子
// 不會落在 PAYMENT_SUFFIX_REPLY_RE 那種「幾乎整句都是數字」的窄範圍內，需要另外
// 用「訊息帶了一組後五碼／末五碼」來偵測。
const PAYMENT_SUFFIX_CODE_RE = /(?:後|末)(?:五|5)碼\s*[:：]?\s*\d{4,6}/

// 真實案例：商家在「自建表單」幫某類訂單（例如賞鯨行程）另外指定了專屬通知對象
// （例如外部合作船公司的 LINE 群組，跟客服人員自己看的通知管道／Telegram 是不同
// 對象）。但客人常常不是被 AI 逐欄位問完表單（走 saveFormSubmissionFromChat 那條
// 「填完標記」流程），而是自己一次把行程/人數/名單都講完，這種情況完全不會產生
// cs_form_submissions，表單指定的對象自然收不到通知。這裡在「訂單確認」工單成立
// 的同一時機（跟結構化表單 batchMode='immediate' 通知的時機一致：欄位齊全、還沒
// 談到付款），额外比對表單的觸發關鍵字，命中的話直接照表單設定的對象補發一份，
// 不用等客人剛好被逐欄位問過。只處理 batchMode==='immediate' 的表單——'manual'
// 是商家自己選的「等專員核對入帳才手動推播給外部廠商」，這裡沒有對應的逐欄位
// 提交紀錄可以讓專員按「確認入帳並推播」，貿然自動推播會繞過那個把關，所以維持
// 現況、仍只靠客服通知管道的工單提醒專員自己判斷；'daily' 彙整同理不處理。
function matchFormsByKeywords(forms: CsChatForm[], text: string): CsChatForm[] {
  if (!text) return []
  return forms.filter(f => {
    const kws = f.trigger_keywords.split(',').map(k => k.trim()).filter(Boolean)
    return kws.some(kw => text.includes(kw))
  })
}

// 對話談成的行程訂單（客人一次講完、沒被逐欄位問表單）也要留一筆表單紀錄，之後才查得到：
// 用 AI 從對話整理出各欄位答案存成 cs_form_submissions（來源 cs_chat），表單設定立即通知的照樣通知。
// 同一位客人近 7 天已有這張表單的紀錄（例如 AI 已走逐欄位流程送出）就不重複建立；
// 帶了匯款資訊時把客人的匯款回報記在 payment_note（專員核對後在表單紀錄按「已付」）。
const NOTE_FIELD_RE = /備註|note|remark/i

async function extractFormAnswers(form: CsChatForm, convo: string): Promise<Record<string, string>> {
  try {
    const geminiKey = process.env.GOOGLE_AI_API_KEY
    if (!geminiKey) return {}
    const google = createGoogleGenerativeAI({ apiKey: geminiKey })
    const fieldList = form.fields.map(f => `- id: ${f.id}｜${f.label}${f.options?.length ? `｜選項：${f.options.join(' / ')}` : ''}`).join('\n')
    const { text } = await generateText({
      model: google('gemini-3.1-flash-lite'),
      messages: [{
        role: 'user',
        content: `你是客服系統的內部工具，負責把對話中客人已確認的訂單整理成表單欄位。\n\n表單「${form.name}」欄位：\n${fieldList}\n\n對話：\n${convo.slice(-5000)}\n\n只填對話裡真的出現的內容（以客人最後確認的版本為準），沒提到的欄位不要填、絕對不要猜。有選項的欄位盡量對應到選項原文。多人資料每人一行。只輸出 JSON 物件，key 是欄位 id、value 是字串，不要其他文字。`,
      }],
    })
    const m = text.match(/\{[\s\S]*\}/)
    if (!m) return {}
    const parsed = JSON.parse(m[0]) as Record<string, unknown>
    const ids = new Set(form.fields.map(f => f.id))
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (ids.has(k) && v != null && String(v).trim()) out[k] = String(v).trim()
    }
    return out
  } catch {
    return {}
  }
}

async function saveOrderToMatchingForms(
  userId: string, platform: string, customerId: string, industry: string,
  forms: CsChatForm[], history: HistoryMsg[], orderText: string, payment: string | null, fromName?: string,
  allowUpdate = false,
): Promise<void> {
  // 有房號欄位的表單（例如早餐直送）要核對當天入住，只走逐欄位填寫流程；訂房確認內容常提到「含早餐」，
  // 不能因為關鍵字命中就幫客人建一筆早餐訂單並通知廚房
  const matched = matchFormsByKeywords(forms, orderText).filter(f => !f.fields.some(x => /房號|房型|room/i.test(x.label)))
  if (!matched.length) return
  const supabase = getServiceClient()
  const since = new Date(Date.now() - 7 * 86400_000).toISOString()
  const convo = history.slice(-20).map(m => `${m.role === 'user' ? '客人' : 'AI'}：${m.content}`).join('\n')
  for (const form of matched) {
    try {
      const noteField = form.fields.find(f => NOTE_FIELD_RE.test(f.label) || f.id === 'note')
      const payNote = payment ? `匯款回報：${payment}` : ''
      const { data: existing } = await supabase.from('cs_form_submissions').select('id, answers, payment_note, paid_at')
        .eq('form_id', form.id).eq('user_id', userId).eq('from_id', customerId).gte('created_at', since)
        .order('created_at', { ascending: false }).limit(1)
      const prev = existing?.[0] as { id: string; answers: Record<string, string>; payment_note: string | null; paid_at: string | null } | undefined
      if (prev && allowUpdate && !prev.paid_at) {
        // AI 又整理了一次訂單（客人改人數、日期等）且還沒付款 → 以最新內容更新同一筆，並通知「已更新」
        const answers = await extractFormAnswers(form, convo)
        if (!Object.keys(answers).length || JSON.stringify(answers) === JSON.stringify(prev.answers)) continue
        await supabase.from('cs_form_submissions')
          .update({ answers, updated_at: new Date().toISOString(), notified_at: null, notify_error: null })
          .eq('id', prev.id)
        if (form.notify_target?.batchMode === 'immediate') {
          const result = await notifyFormSubmission(
            userId, form.notify_target, form.name,
            `${formatFormSubmission(form.name, form.fields, answers, null, true)}${fromName ? `\n客人：${fromName}` : ''}`,
            { fields: form.fields, answers, roomRef: null },
          )
          await supabase.from('cs_form_submissions')
            .update(result.ok ? { notified_at: new Date().toISOString() } : { notify_error: result.error ?? '未知錯誤' })
            .eq('id', prev.id)
        }
        continue
      }
      if (prev) {
        // 已有紀錄：只補上匯款回報，不重複建立、不重複通知
        if (payNote && !(prev.payment_note ?? '').includes(payNote)) {
          await supabase.from('cs_form_submissions')
            .update({ payment_note: [prev.payment_note, payNote].filter(Boolean).join('\n') })
            .eq('id', prev.id)
        }
        continue
      }
      const answers = await extractFormAnswers(form, convo)
      // 整理失敗時至少把 AI 整理的訂單內容原文存進備註，不讓這筆訂單沒有紀錄
      if (!Object.keys(answers).length && noteField) answers[noteField.id] = orderText.slice(0, 1500)
      if (!Object.keys(answers).length) continue
      const { data: row } = await supabase.from('cs_form_submissions').insert({
        form_id: form.id, user_id: userId, industry, answers, source: 'cs_chat', platform, from_id: customerId,
        payment_note: payNote || null,
      }).select('id').single()
      if (!row || form.notify_target?.batchMode !== 'immediate') continue
      const result = await notifyFormSubmission(
        userId, form.notify_target, form.name,
        `${formatFormSubmission(form.name, form.fields, answers, null)}${fromName ? `\n客人：${fromName}` : ''}`,
        { fields: form.fields, answers, roomRef: null },
      )
      await supabase.from('cs_form_submissions')
        .update(result.ok ? { notified_at: new Date().toISOString() } : { notify_error: result.error ?? '未知錯誤' })
        .eq('id', row.id)
    } catch { /* 不中斷主流程 */ }
  }
}

// Order confirmed → open a follow-up ticket so staff see it in the inbox.
// The AI only *says* "會安排專員跟進"; without this nothing notifies staff.
async function maybeCreateOrderTicket(
  userId: string, platform: string, customerId: string, industry: string,
  history: HistoryMsg[], text: string, notifyWebhooks: NotifyWebhook[], forms: CsChatForm[], fromName?: string,
): Promise<void> {
  try {
    // 上一則須是訂單確認清單，且客人給了肯定確認（未表示有誤/取消）
    if (!isOrderConfirmReply(history, text)) return
    const lastAssistant = [...history].reverse().find(m => m.role === 'assistant')?.content ?? ''
    // 同一客戶已有未結的訂單工單 → 不重複建立
    const { data: existing } = await getServiceClient()
      .from('cs_tickets')
      .select('id')
      .eq('user_id', userId).eq('from_id', customerId)
      .eq('intent', '新訂單待跟進')
      .in('status', ['open', 'in_progress'])
      .limit(1)
    if (existing?.length) return
    const summary = await summarizeTicketReason('新訂單待跟進', history, text)
    await getServiceClient().from('cs_tickets').insert({
      user_id: userId, industry, platform, from_id: customerId, from_name: fromName,
      subject: '新訂單待跟進',
      description: `${summary ? `摘要：${summary}\n\n` : ''}客人已確認訂單，請專員跟進。\n\n【訂單確認內容】\n${lastAssistant.slice(0, 1000)}`,
      priority: 'high', intent: '新訂單待跟進',
    })
    // 工單之外，另用 LINE OA 主動 push 通知已綁定的專員 + 工作台設定的工單通知管道
    void notifyStaffOrder(userId, lastAssistant)
    void fireGroupNotify(userId, 'order_confirmed', lastAssistant)
    dispatchTicketNotify(notifyWebhooks, { platform, customerId, industry, fromName }, `🔔 有新訂單已確認，請盡快跟進：\n\n${lastAssistant.slice(0, 900)}`)
    void saveOrderToMatchingForms(userId, platform, customerId, industry, forms, [...history, { role: 'user', content: text }], lastAssistant, null, fromName)
  } catch { /* 不中斷主流程 */ }
}

// 客人提供匯款末五碼 → 不管訂房前面走的是結構化流程還是自由對話，都直接建工單
// 通知管家核對並手動建立訂單，見上方 PAYMENT_SUFFIX_ASK_RE 註解。
async function maybeCreatePaymentProofTicket(
  userId: string, platform: string, customerId: string, industry: string,
  history: HistoryMsg[], text: string, notifyWebhooks: NotifyWebhook[], forms: CsChatForm[], fromName?: string,
): Promise<void> {
  try {
    // 真實案例：AI 問完末五碼後客人先問了戶名，AI 回了一句沒提到末五碼的話，客人才回「末五碼： 84008」——
    // 只看上一則 AI 訊息會漏掉，改看最近 3 則 AI 訊息
    const lastAssistant = history.filter(m => m.role === 'assistant').slice(-3).map(m => m.content).join('\n')
    // 訊號一：AI 剛問完末五碼，客人回一串幾乎全是數字的訊息
    // 訊號二：客人主動用一整句話回報匯款（不管 AI 前一句問了什麼）
    // 訊號三：客人明確表達已匯款、已轉帳或請查收
    const isSuffixReply = PAYMENT_SUFFIX_ASK_RE.test(lastAssistant) && PAYMENT_SUFFIX_REPLY_RE.test(text.trim())
    // 「末五碼：84008」本身就是匯款回報，不需要另外出現「匯款／轉帳」字眼
    const isProofStatement = PAYMENT_SUFFIX_CODE_RE.test(text)
    // 真實需求：客人只簡單說「已經付款了」「已經付款請查收」這類自然說法，未來
    // 就算系統做了 email 自動對帳查詢，也不能因為查不到或還沒做這個功能就不理會——
    // 只要客人明確表達已付款，一律先建工單讓專員人工核對，不能悄悄漏掉。原本的
    // regex 沒涵蓋「已經」+付款動詞、或「付款/支付」+「了/完成」這類常見組合。
    const isPaymentClaim = /已匯款|已轉帳|已付款|已支付|已經付款|已經匯款|已經轉帳|已經支付|匯款完成|轉帳完成|付款完成|支付完成|匯款了|轉帳了|付款了|支付了|付完全額|付完款|轉了|匯了|請查收|請確認(收款|款項)?/.test(text)
    if (!isSuffixReply && !isProofStatement && !isPaymentClaim) return
    const { data: existing } = await getServiceClient()
      .from('cs_tickets')
      .select('id')
      .eq('user_id', userId).eq('from_id', customerId)
      .eq('intent', '付款確認待跟進')
      .in('status', ['open', 'in_progress'])
      .limit(1)
    if (existing?.length) return
    const recentText = history.slice(-15).map(m => `${m.role === 'user' ? '客人' : 'AI'}：${m.content}`).join('\n')
    const summary = await summarizeTicketReason('付款確認待跟進', history, text)
    await getServiceClient().from('cs_tickets').insert({
      user_id: userId, industry, platform, from_id: customerId, from_name: fromName,
      subject: '客人已匯款，需人工核對並建立/更新訂單',
      description: `${summary ? `摘要：${summary}\n\n` : ''}客人回報匯款資訊：「${text.trim()}」，請專員核對款項並手動建立或更新訂單紀錄（本次訂房/行程可能是自由對話談成，系統未必已有結構化訂單資料）。\n\n【近期對話】\n${recentText.slice(0, 1500)}`,
      priority: 'high', intent: '付款確認待跟進',
    })
    // 最近一則 AI 整理的訂單內容（行程、日期、人數、金額），一起附在通知裡
    const orderText = [...history].reverse().find(m => m.role === 'assistant' && /總金額|預訂確認|訂單確認|請匯款至/.test(m.content))?.content ?? ''
    const notifyMsg = `客人已回報匯款：「${text.trim()}」，請核對款項並手動建立/更新訂單。${orderText ? `\n\n【訂單內容】\n${orderText.slice(0, 900)}` : ''}`
    void notifyStaffOrder(userId, notifyMsg)
    dispatchTicketNotify(notifyWebhooks, { platform, customerId, industry, fromName }, notifyMsg)
    // 客人沒有明確回「正確」就直接匯款時，訂單確認那一步不會觸發：在這裡存表單紀錄並通知表單指定對象
    // （例如賞鯨船公司群組）；已有紀錄的話只把匯款回報補進備註
    if (orderText) void saveOrderToMatchingForms(userId, platform, customerId, industry, forms, [...history, { role: 'user', content: text }], orderText, text.trim(), fromName)
  } catch { /* 不中斷主流程 */ }
}

// 開發票/收據需要人工實際處理（列印、放置指定房間、報稅登錄），AI 只能負責收集
// 抬頭與統一編號後轉交，絕對不能自己說「已經幫您開立」或編造發票資訊——真實案例：
// 知識庫本來就有「請提供抬頭與統一編號」的問答，但客人回覆抬頭與統編後，系統完全
// 沒有任何機制通知專員，資訊石沉大海，發票永遠開不出來，也沒人知道要放哪個房間。
const INVOICE_ASK_RE = /抬頭|統一編號|統編/
const TAX_ID_RE = /(?<!\d)\d{8}(?!\d)/

async function maybeCreateInvoiceTicket(
  userId: string, platform: string, customerId: string, industry: string,
  history: HistoryMsg[], text: string, notifyWebhooks: NotifyWebhook[], fromName?: string,
): Promise<void> {
  try {
    const lastAssistant = [...history].reverse().find(m => m.role === 'assistant')?.content ?? ''
    if (!INVOICE_ASK_RE.test(lastAssistant) || !TAX_ID_RE.test(text)) return
    const { data: existing } = await getServiceClient()
      .from('cs_tickets')
      .select('id')
      .eq('user_id', userId).eq('from_id', customerId)
      .eq('intent', '發票開立待處理')
      .in('status', ['open', 'in_progress'])
      .limit(1)
    if (existing?.length) return
    const summary = await summarizeTicketReason('發票開立待處理', history, text)
    await getServiceClient().from('cs_tickets').insert({
      user_id: userId, industry, platform, from_id: customerId, from_name: fromName,
      subject: '客人提供發票抬頭/統一編號，需人工開立發票',
      description: `${summary ? `摘要：${summary}\n\n` : ''}客人回報發票資訊：「${text.trim()}」，請專員協助實際開立發票（若客人訂了多間房，也請確認發票/收據要放在哪個房間）。`,
      priority: 'medium', intent: '發票開立待處理',
    })
    dispatchTicketNotify(notifyWebhooks, { platform, customerId, industry, fromName }, `🔔 客人提供發票資訊，需人工開立發票：\n\n${text.slice(0, 300)}`)
  } catch { /* 不中斷主流程 */ }
}

// 現場狀況（餐點送錯／漏送、設備故障、缺備品等）：AI 無法實際處理，一律建工單通知管家，
// 並禁止 AI 承諾補送、催店家或叫客人去哪裡等候。真實案例：客人說早餐送錯，AI 回「管家已
// 通知早餐店補送」，客人在一樓一直等，人工之後才看到並告知早餐店無法補送。
const ONSITE_ISSUE_RE = /送錯|拿錯|弄錯|做錯|搞錯|漏送|少送|少給|沒送|沒有送|還沒送|送來|還沒來|沒有來|補送|重送|故障|壞掉|壞了|不能用|無法使用|打不開|開不了|不會動|沒熱水|沒有熱水|水不熱|停電|跳電|漏水|淹水|堵住|塞住|蟑螂|有蟲|很髒|好髒|沒有(?:毛巾|浴巾|衛生紙|拖鞋|吹風機|棉被|枕頭|備品)/
// AI 回覆裡出現「已通知／已請／轉給管家」或承諾補送等話術 → 確保真的有工單，不讓客人白等
const ACTION_PROMISE_RE = /已(?:經)?(?:通知|請|轉達|聯絡|告知|交代).{0,8}(?:管家|店家|早餐店|老闆|同仁)|轉(?:給|達|交).{0,4}管家|(?:請|叫|幫您)(?:管家|早餐店|店家).{0,6}(?:催|補|送|處理|過去)|補送|重送|(?:馬上|立刻|立即)(?:送|補)|催一下/
// 退款、退房費、金額補償只能由民宿主決定。真實案例：客人反映沒熱水，真人客服閒置 1 分鐘後 AI 接回，
// 自己承諾「會退您一半的房費作為補償」——知識庫與任何設定都沒有這項規定（知識庫的 50% 是取消訂房規定）。
const COMPENSATION_PROMISE_RE = /(?:退(?!房)|退還|補償|賠償).{0,10}(?:房費|房價|住宿費|費用|款項|金額|元|%|成|一半|半價)|(?:一半|半價|全額).{0,6}(?:房費|房價).{0,4}(?:退|還)/
// 匯款戶名／分行只能照付款資訊講。真實案例：付款資訊只有「將來銀行 (823) 帳號」，客人問戶名，
// AI 回「戶名為林秀嬫」——那是客人自己的名字；客人再問能不能匯到她截圖上的中國信託帳號，AI 也說可以。
const PAYEE_NAME_RE = /戶名(?:為|是|就是|也是|：|:)\s*([^\s，。！!,.、（）()]{2,20})/
const PAYEE_FALLBACK = '不好意思，戶名的部分會由管家確認後提供給您，請以我們提供的匯款帳號為準，管家會盡快回覆您 🙏'
// 客人問收到的訊息（Booking 對話框要求匯訂金等）是真是假：AI 無法查證，不可自行判斷成詐騙或保證是真的。
// 真實案例：台灣 Booking 訂單本來就由民宿收訂金，客人問 Booking 對話框的訂金匯款訊息，AI 回「經確認，這是詐騙訊息！」
const SCAM_VERDICT_RE = /詐騙|詐欺|釣魚|假冒|冒充|不實訊息|scam|fraud|phishing/i
const SCAM_VERDICT_FALLBACK = '感謝您特地來詢問！我們會請管家確認您收到的訊息內容與匯款資訊，確認後盡快回覆您，匯款前請先等候管家回覆 🙏'
// 業者規定：Booking／Agoda 等訂房平台對話框、本民宿官方 LINE 與官方帳號傳的匯款訊息都是民宿本人發的，屬正常；
// 只有簡訊、陌生電話、其他帳號等「其他管道」才可疑。客人提到官方管道時，AI 說是詐騙一律換成這句。
const OFFICIAL_CHANNEL_RE = /booking|繽客|agoda|官方|line|對話框|訊息框|站內|平台/i
const OFFICIAL_CHANNEL_REPLY = '您好！Booking 等訂房平台的對話框、本民宿官方 LINE 與官方帳號傳送的訊息，都是我們民宿本人發出的，不是詐騙，請放心 😊 台灣的 Booking 訂單是由民宿直接收取訂金，請依訊息指示匯款即可。若是透過簡訊、陌生電話或其他帳號收到的匯款要求，請先不要匯款，並來這裡跟我們確認 🙏'
// 寄放行李分兩種：入住前提早到 vs 退房後。真實案例：客人問「若提早到方便寄放行李嗎」，
// 知識庫兩題都有，AI 卻回了退房後那題。依客人用詞明確告訴 AI 是哪一種。
function luggageHint(message: string): string {
  if (!/行李|寄放/.test(message)) return ''
  const early = /提早|提前|早到|先到|早點到|入住前|還沒入住|check.?in\s*前|中午到|上午到/i.test(message)
  const after = /退房後|退房之後|退房完|check.?out\s*後|離開後/i.test(message)
  if (early && !after) return '\n\n【系統判斷】客人問的是「入住前提早抵達、先寄放行李」，請依知識庫中「早到可以寄放行李」的答案回覆，不要回答退房後寄放行李的內容。'
  if (after && !early) return '\n\n【系統判斷】客人問的是「退房後寄放行李」，請依知識庫中「退房後可以寄放行李」的答案回覆。'
  return ''
}

const PAYMENT_QUESTION_RE =/付款|付了|先付|再付|補付|要付|匯款|轉帳|繳費|尾款|餘款|訂金|金額|多少錢|國旅補助|補助/
const COMPENSATION_FALLBACK = '非常抱歉造成您的不便！補償方式需要由管家確認，已通知管家，管家會盡快與您聯繫說明。'
// 管家還在處理客人先前反映的現場狀況：AI 照常回答其他問題，但這件事只能說「管家處理中」。
// 真實案例：客人沒熱水，員工處理中閒置 1 分鐘，AI 接回自己承諾「退一半房費」。
function buildOnsiteInProgressInstruction(issues: string[]): string {
  return `\n\n【系統提示——最高優先，覆蓋知識庫與上方其他指示】管家正在處理這位客人先前反映的現場狀況：\n${issues.map(i => `- ${i}`).join('\n')}\n客人這則訊息如果是在問、催或抱怨這件事（例如進度、好了沒、什麼時候來），只能回覆「管家正在處理中，會盡快回覆您」並致歉，不可以說明處理方式、承諾時間、提出任何補償或退款。客人問的是其他無關的事（例如 WiFi、停車、早餐、退房時間），照常正常回答，不用提這件事。`
}

const ONSITE_ISSUE_INSTRUCTION = `\n\n【系統提示——最高優先，覆蓋知識庫與上方其他指示】客人反映現場狀況（例如餐點送錯／漏送、設備故障、缺少備品），系統已經真的建立工單通知專員（管家）。這則回覆只能先致歉，並告知「已通知管家，管家會盡快回覆您處理方式」。絕對不可以承諾任何處理結果或時間（例如補送、重送、馬上送過去、已請早餐店／店家處理、幫您催），也絕對不可以叫客人下樓、到某處等候或先去看看——能不能處理、怎麼處理只能由管家確認後回覆。`

async function createOnsiteIssueTicket(
  userId: string, platform: string, customerId: string, industry: string,
  history: HistoryMsg[], text: string, notifyWebhooks: NotifyWebhook[], fromName?: string,
): Promise<void> {
  try {
    const since = new Date(Date.now() - 3 * 3600_000).toISOString()
    const { data: existing } = await getServiceClient()
      .from('cs_tickets')
      .select('id')
      .eq('user_id', userId).eq('from_id', customerId)
      .eq('intent', '現場狀況待處理')
      .in('status', ['open', 'in_progress'])
      .gte('created_at', since)
      .limit(1)
    // 已有未結工單：不重建，但客人追問（例如「還沒送來」）仍要再通知一次
    if (existing?.length) {
      dispatchTicketNotify(notifyWebhooks, { platform, customerId, industry, fromName }, `🔔 客人追問現場狀況：\n\n${text.slice(0, 300)}`)
      return
    }
    const summary = await summarizeTicketReason('現場狀況待處理', history, text)
    await getServiceClient().from('cs_tickets').insert({
      user_id: userId, industry, platform, from_id: customerId, from_name: fromName,
      subject: `現場狀況：${text.slice(0, 60)}`,
      description: `${summary ? `摘要：${summary}\n\n` : ''}客人反映現場狀況，AI 無法實際處理，請管家確認處理方式並回覆客人。\n\n客人訊息：「${text.trim()}」`,
      priority: 'high', intent: '現場狀況待處理',
    })
    dispatchTicketNotify(notifyWebhooks, { platform, customerId, industry, fromName }, `🔔 客人反映現場狀況，需管家處理：\n\n${summary || text.slice(0, 300)}`)
  } catch { /* 不中斷主流程 */ }
}

// 每累積幾則對話才重新生成一次客戶摘要，不必每則訊息都多花一次 AI 呼叫
const CUSTOMER_SUMMARY_INTERVAL = 5

// ── 客戶摘要自動更新 ─────────────────────────────────────────────────────
// cs_customers.summary 欄位本來就會被 buildSellSection() 讀出來注入 AI prompt，
// 變成「回頭客背景：『...』，勿重問已知資訊」，但過去完全沒有任何地方會寫入這個
// 欄位——沒有自動摘要、也沒有客服手動編輯介面，等於這個個人化機制形同虛設。這裡
// 每累積 CUSTOMER_SUMMARY_INTERVAL 則對話，用 AI 重新統整一次摘要並寫回：內容
// 除了「已知資訊」（讓客服/AI 不用重問），也整理「這位客人可能感興趣的方向」，
// 供之後主動推廣時參考——不限特定行業，內容完全依實際對話生成，看不出來就不寫。
async function maybeUpdateCustomerSummary(
  userId: string, platform: string, customerId: string, industry: string,
  history: HistoryMsg[], previousSummary: string | null,
): Promise<void> {
  const geminiKey = process.env.GOOGLE_AI_API_KEY
  if (!geminiKey) return
  try {
    const conversation = history.slice(-40)
      .map(m => `${m.role === 'user' ? '客戶' : 'AI客服'}：${m.content}`)
      .join('\n')
    if (!conversation.trim()) return
    const google = createGoogleGenerativeAI({ apiKey: geminiKey })
    const { text: summaryText } = await generateText({
      model: google('gemini-3.1-flash-lite'),
      messages: [{
        role: 'user',
        content: `你是客服系統的客戶側寫助理。以下是與同一位客人累積至今的對話紀錄，請統整成一段簡短的客戶背景摘要（100字以內，繁體中文，不分點、不加標題），內容包含：已經確認過的個人偏好/需求/身份資訊（讓客服下次不用重問），以及這位客人可能感興趣、適合主動推廣的方向（如果從對話看得出來的話）。看不出偏好或推廣方向就不要瞎猜，只寫確定看得出來的部分。\n\n${previousSummary ? `先前的摘要：「${previousSummary}」\n\n` : ''}對話紀錄：\n${conversation}`,
      }],
    })
    const summary = summaryText.trim().slice(0, 300)
    if (!summary) return
    await getServiceClient().from('cs_customers')
      .update({ summary, updated_at: new Date().toISOString() })
      .eq('user_id', userId).eq('platform', platform).eq('from_id', customerId).eq('industry', industry)
  } catch { /* 摘要生成失敗不影響主流程，下次累積到門檻再試一次 */ }
}

// Build the next history array; only record the assistant turn when the bot actually replied
function withTurn(history: HistoryMsg[], text: string, reply: string): HistoryMsg[] {
  const h: HistoryMsg[] = [...history, { role: 'user', content: text }]
  if (reply) h.push({ role: 'assistant', content: reply })
  return h
}

export interface TourParticipant {
  name?: string
  idNumber: string
  birthday?: string
}

export function extractParticipantsAndPhone(text: string): { participants: TourParticipant[]; phone: string | null } {
  if (!text || typeof text !== 'string') return { participants: [], phone: null }

  const raw = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean)

  // 台灣手機號碼抽取：09xx-xxx-xxx 或 09xxxxxxxx
  let phone: string | null = null
  const phoneMatch = raw.match(/(?:09\d{2}[- ]?\d{3}[- ]?\d{3}|09\d{8})/)
  if (phoneMatch) {
    phone = phoneMatch[0].replace(/[- ]/g, '')
  }

  // 台灣身分證字號正則：1 碼大寫英文字母 + 1,2,8,9 + 8 碼數字
  const idRegex = /[A-Z][1289]\d{8}/g
  const idMatches: Array<{ id: string; index: number }> = []
  let m: RegExpExecArray | null
  while ((m = idRegex.exec(raw)) !== null) {
    idMatches.push({ id: m[0], index: m.index })
  }

  const participants: TourParticipant[] = []
  const isChineseName = (str: string) => /^[\u4e00-\u9fa5]{2,5}$/.test(str)
  const extractDate = (str: string) => {
    // 支援格式：62/09/24, 1991/04/04, 62.09.24, 62-09-24, 62年9月24日, 民國62年9月24日
    const dMatch = str.match(/(?:民國)?(\d{2,4})[年\/\.\-](\d{1,2})[月\/\.\-](\d{1,2})日?/)
    if (dMatch) {
      return `${dMatch[1]}/${dMatch[2].padStart(2, '0')}/${dMatch[3].padStart(2, '0')}`
    }
    return null
  }

  if (idMatches.length > 0) {
    for (const item of idMatches) {
      const id = item.id
      let name: string | undefined
      let birthday: string | undefined

      const lineIdx = lines.findIndex(l => l.includes(id))
      if (lineIdx !== -1) {
        const line = lines[lineIdx]
        const cleanLine = line.replace(/身分證(字號)?[:：]?/g, '').replace(/姓名[:：]?/g, '').replace(/生日[:：]?/g, '')
        const rawBefore = cleanLine.slice(0, cleanLine.indexOf(id)).trim()
        const afterId = cleanLine.slice(cleanLine.indexOf(id) + id.length).trim()
        const cleanBefore = rawBefore.replace(/(?:09\d{2}[- ]?\d{3}[- ]?\d{3}|09\d{8})/g, '').trim()
        const beforeTokens = cleanBefore.split(/[\s,，、/]+/).filter(Boolean)
        const lastToken = beforeTokens[beforeTokens.length - 1]

        if (lastToken && isChineseName(lastToken)) {
          name = lastToken
        }
        if (afterId) {
          const b = extractDate(afterId)
          if (b) birthday = b
        }

        if (!name && lineIdx > 0) {
          const prevLine = lines[lineIdx - 1].replace(/姓名[:：]?/g, '').trim()
          if (isChineseName(prevLine)) {
            name = prevLine
          }
        }
        if (!birthday && lineIdx < lines.length - 1) {
          const nextLine = lines[lineIdx + 1].replace(/生日[:：]?/g, '').trim()
          const b = extractDate(nextLine)
          if (b) birthday = b
        }
        if (!birthday && lineIdx < lines.length - 2) {
          const b = extractDate(lines[lineIdx + 2].replace(/生日[:：]?/g, '').trim())
          if (b) birthday = b
        }
      }

      participants.push({
        name: name || undefined,
        idNumber: id,
        birthday: birthday || undefined,
      })
    }
  }

  return { participants, phone }
}

// Single entry point for every platform: human handoff → ticket, else AI reply; logs both.
// Returns '' when the bot should stay silent (a human has taken over).
// 訊息只有訂單號碼或訂房手機（可帶「訂單編號」「agoda」「手機」等前綴字）
function isCredentialOnlyMessage(text: string): boolean {
  const core = text.replace(/訂單|訂房|編號|號碼|單號|手機|電話|agoda|booking|trip|[\s:：#\-()（）]/gi, '')
  return /^(?:[A-Za-z]{0,8}\d{6,20}|\+?\d{9,13})$/.test(core)
}

async function replyToCustomer(
  userId: string, platform: string, customerId: string,
  knowledge: CsKnowledge, history: HistoryMsg[], text: string, gapNote: string,
  fromName?: string, imageBuffer?: Buffer, imageMimeType?: string,
  clientLocale?: string,
  msgRef?: MsgRef,
): Promise<string> {
  // Rate limit (per-customer + per-tenant) before any LLM call — caps spam / API-cost abuse
  const withinLimit = await checkRateLimit(`${userId}:${customerId}`, 30, 60)
    && await checkRateLimit(`u:${userId}`, 600, 60)
  if (!withinLimit) return ''  // over limit → drop silently

  // A human is already handling this customer → check if user/staff wants to resume AI
  // 例外：客人這則只有訂單號碼／訂房手機 → 照常讓 AI 查訂房系統給密碼（入住時間限制照舊）。
  // 真實案例：真人客服請客人「輸入 agoda 訂單編號取得密碼」，客人傳了訂單號碼，但真人剛發過訊息、AI 靜音，客人多等了 2 分鐘。
  if (!isCredentialOnlyMessage(text) && await hasOpenHandoff(userId, customerId)) {
    // 專員或客人輸入「自動」、「恢復AI」、「開啟AI」等解除手動模式
    const RESUME_AI_RE = /^(?:切換|恢復|開啟|啟動|換回|轉成|改為)?(?:AI)?自動(?:模式|回覆)?$|^(?:開啟|啟動|恢復|開|叫)?\s*AI(?:\s*(?:回覆|接手|開啟|啟動|自動|回))?$|^AI\s*(?:開啟|啟動|恢復|接手|開|回覆|回)$|^(?:恢復|開啟|啟動)$/i
    if (RESUME_AI_RE.test(text.trim())) {
      try {
        await getServiceClient()
          .from('cs_tickets')
          .update({ status: 'resolved' })
          .eq('user_id', userId).eq('from_id', customerId)
          .eq('intent', '人工客服請求').in('status', ['open', 'in_progress'])
      } catch { /* ignore */ }
      const reply = '已切換為【AI 自動回覆模式】🤖✅，AI 客服已恢復服務！'
      void logCsMessage(userId, platform, customerId, knowledge.industry, text, reply, fromName, '恢復AI自動回覆', msgRef)
      return reply
    }

    // 即使在真人接管靜音期間，若客人傳送匯款證明或發票需求，依然開工單通知專員（不漏收付款證據）
    void maybeCreatePaymentProofTicket(userId, platform, customerId, knowledge.industry, history, text, knowledge.notifyWebhooks, knowledge.csForms, fromName)
    void maybeCreateInvoiceTicket(userId, platform, customerId, knowledge.industry, history, text, knowledge.notifyWebhooks, fromName)

    void classifyGeneralIntent(text).then(intent => logCsMessage(userId, platform, customerId, knowledge.industry, text, '', fromName, intent, msgRef))
    return ''
  }

  // 檢查專員或客人是否輸入「手動」、「關閉AI」、「閉嘴」、「不要回」、「暫停」等切換為手動模式
  const MANUAL_SWITCH_RE = /^(?:切換|轉成|改為)?手動(?:模式)?$|^(?:關閉|關|暫停|停止|停)\s*AI$|^AI\s*(?:關閉|關|暫停|停止|停)$|^(?:AI)?(?:閉嘴|安靜|不要吵)$|^(?:先)?不要回(?:覆)?$|^(?:真人|專員|管家)(?:接手|來回)$|^(?:我來回|換我|我接手)$|^暫停$/i
  if (MANUAL_SWITCH_RE.test(text.trim())) {
    try {
      await getServiceClient().from('cs_tickets').insert({
        user_id: userId, industry: knowledge.industry, platform, from_id: customerId, from_name: fromName,
        subject: '手動模式（AI 已暫停）', description: '專員或客人於通訊軟體輸入切換手動/暫停指令',
        priority: 'high', intent: '人工客服請求', status: 'open',
      })
      dispatchTicketNotify(knowledge.notifyWebhooks, { platform, customerId, industry: knowledge.industry, fromName }, `🔔 已切換為手動客服模式（AI 暫停）：\n\n${text.slice(0, 300)}`)
    } catch { /* ignore */ }
    const reply = '已切換為【手動客服模式】🤖❌，AI 已暫停回覆。真人專員接手為您服務。\n（若要恢復 AI 自動回覆，隨時輸入「自動」或「恢復AI」即可切回）'
    void logCsMessage(userId, platform, customerId, knowledge.industry, text, reply, fromName, '人工客服請求', msgRef)
    return reply
  }

  if (HUMAN_ESCALATION_RE.test(text)) {
    // 摘要需要一次 LLM 呼叫，不能拖慢客人這則罐頭回覆——fire-and-forget，
    // 摘要生成期間客人先收到「已安排專員」的回覆，工單內容稍後才補齊。
    void (async () => {
      try {
        const summary = await summarizeTicketReason('人工客服請求', history, text)
        await getServiceClient().from('cs_tickets').insert({
          user_id: userId, industry: knowledge.industry, platform, from_id: customerId, from_name: fromName,
          subject: text.slice(0, 80),
          description: summary ? `摘要：${summary}\n\n客人原始訊息：「${text.trim()}」` : `客人要求人工客服：「${text.trim()}」`,
          priority: 'high', intent: '人工客服請求',
        })
        dispatchTicketNotify(knowledge.notifyWebhooks, { platform, customerId, industry: knowledge.industry, fromName }, `🔔 客人要求人工客服：\n\n${summary || text.slice(0, 300)}`)
      } catch { /* ignore */ }
    })()
    const reply = '好的，已為您安排專人服務，客服人員會盡快與您聯繫，請稍候 🙏\n（若要重新開啟 AI，請隨時輸入「自動」）'
    void logCsMessage(userId, platform, customerId, knowledge.industry, text, reply, fromName, '人工客服請求', msgRef)
    return reply
  }

  // ── 退換貨/退款：一律轉人工（沒有任何方案支援 AI 自動執行退款）──────────
  // 單純問取消/退款政策（沒有要求真的採取行動）不轉人工，讓 AI 照常回答問題。
  const isRefundPolicyQuestion = REFUND_POLICY_RE.test(text) && !REFUND_ACTION_RE.test(text)
  if (REFUND_RE.test(text) && !isRefundPolicyQuestion) {
    void (async () => {
      try {
        const summary = await summarizeTicketReason('人工客服請求（退換貨/退款）', history, text)
        await getServiceClient().from('cs_tickets').insert({
          user_id: userId, industry: knowledge.industry, platform, from_id: customerId, from_name: fromName,
          subject: text.slice(0, 80),
          description: summary ? `摘要：${summary}\n\n客人原始訊息：「${text.trim()}」` : `客人提出退換貨/退款需求：「${text.trim()}」`,
          priority: 'high', intent: '人工客服請求',
        })
        dispatchTicketNotify(knowledge.notifyWebhooks, { platform, customerId, industry: knowledge.industry, fromName }, `🔔 客人提出退換貨/退款需求：\n\n${summary || text.slice(0, 300)}`)
      } catch { /* ignore */ }
    })()
    const reply = '好的，退換貨/退款需要專人為您處理，已為您安排專人服務，客服人員會盡快與您聯繫，請稍候 🙏'
    void logCsMessage(userId, platform, customerId, knowledge.industry, text, reply, fromName, '退換貨/退款', msgRef)
    return reply
  }

  // ── L3 圖片辨識門檻：免費層不解鎖，文字降級 + 通知老闆升級（省成本，不呼叫 AI）──
  const { features: planFeatures } = await getCsEntitlements(getServiceClient(), userId)
  if (imageBuffer && imageMimeType && !planFeatures.advancedSupport) {
    void notifyOwnerUpgradeNudge(userId, 'image', text || '（客人傳送圖片）')
    const reply = IMAGE_DOWNGRADE_REPLY
    void logCsMessage(userId, platform, customerId, knowledge.industry, text, reply, fromName, '圖片諮詢', msgRef)
    return reply
  }

  // 免費層客訴：AI 照常回覆（走 L2），但同步提醒老闆升級可解鎖更完整的客訴處理
  if (!planFeatures.advancedSupport && COMPLAINT_RE.test(text)) {
    void notifyOwnerUpgradeNudge(userId, 'complaint', text)
  }

  // 認識客戶 + 問價次數 → 業務指引；回覆後更新追蹤資料
  const convoPriceAsks = [...history.filter(m => m.role === 'user').map(m => m.content), text].filter(t => PRICE_RE.test(t)).length
  const isPriceAskNow = PRICE_RE.test(text)
  // 統一客戶系統（CRM）的客人檔案：與下方 cs_customers 查詢並行，逾時或查不到回傳空字串
  const crmSectionP = buildCrmSection(getServiceClient(), userId, platform, customerId)
  let cust: CsCustomerRow | null = null
  try {
    const { data } = await getServiceClient()
      .from('cs_customers')
      .select('name, summary, stage, price_ask_count, message_count, discount_offered_at, facts')
      .eq('user_id', userId).eq('platform', platform).eq('from_id', customerId).eq('industry', knowledge.industry)
      .single()
    cust = (data as CsCustomerRow | null) ?? null
  } catch { /* 表可能尚未建立 */ }

  // 自動抽取並即時合併行程參加者資料（身分證字號、姓名、生日）與手機號碼
  const extracted = extractParticipantsAndPhone(text)
  const currentFacts: Record<string, any> = { ...(cust?.facts ?? {}) }
  let factsUpdated = false

  if (extracted.phone && (!currentFacts.phone || currentFacts.phone !== extracted.phone)) {
    currentFacts.phone = extracted.phone
    factsUpdated = true
  }

  if (extracted.participants.length > 0) {
    let existingParts: TourParticipant[] = []
    try {
      if (typeof currentFacts.participants === 'string') {
        existingParts = JSON.parse(currentFacts.participants)
      } else if (Array.isArray(currentFacts.participants)) {
        existingParts = currentFacts.participants
      }
    } catch {}

    for (const newP of extracted.participants) {
      const existIdx = existingParts.findIndex(p => p.idNumber === newP.idNumber)
      if (existIdx >= 0) {
        if (newP.name && (!existingParts[existIdx].name || existingParts[existIdx].name === '已登記')) {
          existingParts[existIdx].name = newP.name
          factsUpdated = true
        }
        if (newP.birthday && (!existingParts[existIdx].birthday || existingParts[existIdx].birthday === '已登記')) {
          existingParts[existIdx].birthday = newP.birthday
          factsUpdated = true
        }
      } else {
        existingParts.push(newP)
        factsUpdated = true
      }
    }
    currentFacts.participants = JSON.stringify(existingParts)
    factsUpdated = true
  }

  // 偵測行程名稱並記錄
  const tourMatch = text.match(/(?:參加)?(401高地|賞鯨\+繞島\+登島|賞鯨\+繞島|繞島\+登島|二合一|三合一|賞鯨|牛奶湖)/)
  if (tourMatch && !currentFacts.tour) {
    currentFacts.tour = tourMatch[1] + '行程'
    factsUpdated = true
  }

  // 偵測出海行程出發班次時間
  const timeslotMatch = text.match(/(?:早上|上午|下午)?\s*([0-9]{1,2}[:：點時][0-9]{0,2})\s*(?:班次|出發)?/)
  if (timeslotMatch && !currentFacts.tourTimeslot) {
    currentFacts.tourTimeslot = timeslotMatch[0].trim()
    factsUpdated = true
  }

  // 偵測人數
  const headcountMatch = text.match(/([0-9一二三四五六七八九十]+)\s*(?:位|人|名)/)
  if (headcountMatch && !currentFacts.tourHeadcount) {
    currentFacts.tourHeadcount = headcountMatch[0].trim()
    factsUpdated = true
  }

  // 偵測匯款意向或回報
  const paidMatch = /已匯款|已轉帳|匯款完成|付款完成|已付|請查收/.test(text)
  if (paidMatch && !currentFacts.paymentStatus) {
    currentFacts.paymentStatus = '客人回報已匯款，待管家核對'
    factsUpdated = true
  }

  if (factsUpdated) {
    if (!cust) {
      cust = {
        name: fromName || null,
        summary: null,
        stage: 'inquiring',
        price_ask_count: 0,
        message_count: 0,
        discount_offered_at: null,
        facts: currentFacts,
      }
    } else {
      cust.facts = currentFacts
    }
    // 即時寫入 cs_customers 避免任何非同步中斷丟失
    void getServiceClient().from('cs_customers').upsert({
      user_id: userId, platform, from_id: customerId, industry: knowledge.industry,
      name: fromName || cust.name || null,
      facts: currentFacts,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,platform,from_id,industry' })
  }

  // 客人確認訂房清單 → 依訂房系統設定的客服訂房模式寫入訂單（manual：待確認申請；ai：正式訂單待付款）
  let bookingCommitSection = ''
  if (knowledge.bookingFlowEnabled && knowledge.csBookingMode === 'refer' && isOrderConfirmReply(history, text)
    && ROOM_BOOKING_TEXT_RE.test([...history].reverse().find(m => m.role === 'assistant')?.content ?? '')) {
    // 不代訂：只轉達客服（maybeCreateOrderTicket 會建工單通知）並提供官網預訂連結
    bookingCommitSection = buildReferInstruction(knowledge.officialBookingUrl)
  } else if (knowledge.bookingFlowEnabled && (knowledge.csBookingMode === 'manual' || knowledge.csBookingMode === 'ai') && isOrderConfirmReply(history, text) && process.env.GOOGLE_AI_API_KEY) {
    try {
      const google = createGoogleGenerativeAI({ apiKey: process.env.GOOGLE_AI_API_KEY })
      bookingCommitSection = await commitCsRoomBooking(
        getServiceClient(), userId, [...history, { role: 'user', content: text }],
        google('gemini-2.5-flash'), knowledge.csBookingMode, `${platform}${fromName ? `／${fromName}` : ''}`,
      )
    } catch { /* 寫單失敗不中斷回覆，維持原本流程 */ }
  }

  const onsiteIssue = ONSITE_ISSUE_RE.test(text)
  if (onsiteIssue) void createOnsiteIssueTicket(userId, platform, customerId, knowledge.industry, history, text, knowledge.notifyWebhooks, fromName)
  let onsiteSection = onsiteIssue ? ONSITE_ISSUE_INSTRUCTION : ''
  if (!onsiteIssue) {
    try {
      const openIssues = await getOpenOnsiteIssues(getServiceClient(), userId, customerId)
      if (openIssues.length) onsiteSection = buildOnsiteInProgressInstruction(openIssues)
    } catch { /* 查不到就照常回覆 */ }
  }

  const rawReply = await getAIReply(text, knowledge, history, userId, buildSellSection(cust, convoPriceAsks, isPriceAskNow, text) + (await crmSectionP), gapNote, imageBuffer, imageMimeType, platform, customerId, !!cust?.discount_offered_at, (cust?.facts as Record<string, any> | undefined), bookingCommitSection, onsiteSection, clientLocale || (cust?.facts as Record<string, any> | undefined)?.clientLanguage)
  const { visibleReply: withoutForm, submit: formSubmit } = extractFormSubmit(rawReply.split(HUMAN_AGENT_TAG).join(''))
  const { visibleReply: aiReply, offered: discountJustOffered } = extractDiscountOffered(withoutForm)
  // AI 自己承諾退款／退房費／金額補償 → 換成安全回覆並建工單通知管家（促成工具箱正式給的折扣除外）
  // 客人在問取消／改期時，AI 照知識庫回答退款規定是正常的，不攔
  const compensationHit = !discountJustOffered && !/取消|退訂|改期|延期/.test(text) && COMPENSATION_PROMISE_RE.test(aiReply)
  // 客人在問付款／尾款／補助後金額（不是客訴要補償）：AI 算出來的金額一樣不能直接給，但要回「管家核對金額」，
  // 不是「補償方式」。真實案例：客人問「補助後是 1500 嗎？扣掉先付的 800 再付 700 嗎？」，AI 回覆被換成「補償方式需要由管家確認」。
  const paymentQuestion = compensationHit && PAYMENT_QUESTION_RE.test(text)
  const compensationPromised = compensationHit && !paymentQuestion
  const payeeName = aiReply.match(PAYEE_NAME_RE)?.[1]?.replace(/(沒錯|喔|唷|哦|呢|喲|唷)+$/, '')
  const payeeSources = [knowledge.paymentInfo, knowledge.knowledgeBase, ...knowledge.bookingFlows.map(f => f.paymentInfo ?? '')].join('\n')
  const payeeFabricated = !!payeeName && !payeeSources.includes(payeeName)
  // 不再因為知識庫出現「詐騙」字樣就整個放行（知識庫可能正寫著「不是詐騙」）；改依客人說的管道決定替換內容
  const scamVerdict = SCAM_VERDICT_RE.test(aiReply) && !/不是詐騙|並非詐騙|不是假的/.test(aiReply)
  // 客人說的是官方管道（Booking 對話框、官方 LINE…）→ 一律是正常訊息；其他管道才請管家確認
  const officialChannel = scamVerdict && OFFICIAL_CHANNEL_RE.test(text)
  // 表單房號查無當天入住：直接併進這次回覆（原本另外推播一則，LINE 推播會吃每月額度）
  const formRoomIssue = formSubmit ? await formSubmitRoomIssue(userId, knowledge.csForms, formSubmit) : null
  const guardedReply = formRoomIssue ? `不好意思，${formRoomIssue}`
    : paymentQuestion ? BALANCE_ESCALATION_FALLBACK
    : compensationPromised ? COMPENSATION_FALLBACK : payeeFabricated ? PAYEE_FALLBACK
    : scamVerdict ? (officialChannel ? OFFICIAL_CHANNEL_REPLY : SCAM_VERDICT_FALLBACK) : aiReply
  const giftReply = await fillEsimGiftCodes(guardedReply, userId, knowledge.discountGifts, fromName || customerId, platform, customerId, text)
  const reply = knowledge.welcomeEsimCouponCode && giftReply
    ? await appendWelcomeEsim(giftReply, userId, platform, customerId, knowledge.industry, knowledge.welcomeEsimCouponCode, fromName || customerId)
    : giftReply
  if (reply.includes(ESIM_GIFT_FAILED)) void createOnsiteIssueTicket(userId, platform, customerId, knowledge.industry, history, `eSIM 贈品兌換碼自動產生失敗，請人工提供：${text}`, knowledge.notifyWebhooks, fromName)
  if (scamVerdict && !officialChannel) void createOnsiteIssueTicket(userId, platform, customerId, knowledge.industry, history, `客人詢問收到的訊息是否屬實：${text}`, knowledge.notifyWebhooks, fromName)
  if (payeeFabricated) void createOnsiteIssueTicket(userId, platform, customerId, knowledge.industry, history, `客人詢問匯款戶名：${text}`, knowledge.notifyWebhooks, fromName)
  if (compensationPromised) void createOnsiteIssueTicket(userId, platform, customerId, knowledge.industry, history, text, knowledge.notifyWebhooks, fromName)
  if (paymentQuestion) void createBalanceCheckTicket(userId, platform, customerId, knowledge.industry, text, knowledge.notifyWebhooks, history)
  if (formSubmit && !formRoomIssue) void saveFormSubmissionFromChat(userId, platform, customerId, knowledge.industry, knowledge.csForms, formSubmit, fromName, knowledge.notifyWebhooks)
  // AI 整理好訂單並請客人付款（例如賞鯨行程報上總金額與匯款帳號）＝資料已齊全：立刻存表單紀錄（未付款）並通知表單指定對象，
  // 不等客人回「正確」或回報匯款——真實案例：近 90 天 4 筆賞鯨訂單只有 1 筆送到船公司群組
  else if (/總金額/.test(reply) && /匯款|預付|付款/.test(reply)) {
    void saveOrderToMatchingForms(userId, platform, customerId, knowledge.industry, knowledge.csForms,
      [...history, { role: 'user', content: text }, { role: 'assistant', content: reply }], reply, null, fromName, true)
  }
  void classifyGeneralIntent(text).then(intent => logCsMessage(userId, platform, customerId, knowledge.industry, text, reply, fromName, intent, msgRef))
  // AI 仍說了「已通知管家」「補送」等話 → 確保真的有工單通知管家
  if (!onsiteIssue && !compensationPromised && ACTION_PROMISE_RE.test(reply)) {
    void createOnsiteIssueTicket(userId, platform, customerId, knowledge.industry, history, text, knowledge.notifyWebhooks, fromName)
  }

  // 客人確認訂單 → 開待跟進工單（AI 只會口頭說「安排專員」，本身不通知）
  if (knowledge.bookingFlowEnabled) {
    void maybeCreateOrderTicket(userId, platform, customerId, knowledge.industry, history, text, knowledge.notifyWebhooks, knowledge.csForms, fromName)
  }
  // 客人提供匯款末五碼 → 不論訂房走的是哪套流程，都直接建工單通知管家核對
  void maybeCreatePaymentProofTicket(userId, platform, customerId, knowledge.industry, history, text, knowledge.notifyWebhooks, knowledge.csForms, fromName)
  // 客人回覆發票抬頭/統一編號 → 直接建工單通知專員實際開立發票，不能只靠 AI 口頭收下
  void maybeCreateInvoiceTicket(userId, platform, customerId, knowledge.industry, history, text, knowledge.notifyWebhooks, fromName)

  try {
    let stage = cust?.stage ?? 'new'
    if (convoPriceAsks >= 2) stage = 'negotiating'
    else if (isPriceAskNow) stage = 'quoted'
    else if (stage === 'new') stage = 'inquiring'
    const newMessageCount = (cust?.message_count ?? 0) + 1
    await getServiceClient().from('cs_customers').upsert({
      user_id: userId, platform, from_id: customerId, industry: knowledge.industry,
      name: fromName || cust?.name || null,
      stage,
      price_ask_count: (cust?.price_ask_count ?? 0) + (isPriceAskNow ? 1 : 0),
      message_count: newMessageCount,
      summary: cust?.summary ?? null,
      discount_offered_at: cust?.discount_offered_at ?? (discountJustOffered && !reply.includes(GIFT_NIGHTS_BLOCKED) && reply !== COMPLAINT_GIFT_BLOCKED ? new Date().toISOString() : null),
      // 不寫 facts：cust 是本輪開頭讀的舊快照，AI 回覆期間 saveConfirmedFacts 剛存進去的訂單號碼
      // 會被這裡整筆蓋掉（真實案例：客人 14:23 用訂單號查到資料，14:51 再問房門密碼時系統只記得
      // 手機、手機又查不到 Booking.com 訂單，AI 回「查不到密碼」）。新客人由欄位預設值 '{}' 建立。
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,platform,from_id,industry' })

    if (newMessageCount % CUSTOMER_SUMMARY_INTERVAL === 0) {
      void maybeUpdateCustomerSummary(
        userId, platform, customerId, knowledge.industry,
        [...history, { role: 'user', content: text }, { role: 'assistant', content: reply }],
        cust?.summary ?? null,
      )
    }
  } catch { /* 表可能尚未建立 */ }

  return reply
}

// 自建表單（cs_forms）中設有觸發關鍵字的表單 → CS 對話中主動詢問並收集
interface CsChatForm {
  id: string
  name: string
  slug: string
  fields: CsFormField[]
  trigger_keywords: string
  notify_target: CsFormNotifyTarget
  confirm_before_fields: boolean
  pricing_rules: CsFormPricingRule[]
}

// 贈品/賠禮清單——同一份清單同時給兩種情境用：客人議價猶豫時（折扣或贈品擇一），
// 或客人已消費/入住後客訴、不滿意時（只能給贈品當賠禮，不能再打折）。
export interface CsGiftItem {
  id: string
  name: string
  situation: string
  esimCouponCode?: string // eSIM 商店範本券代碼：送出時系統自動產生客人專屬兌換碼
  minNights?: number // 最少住宿晚數：系統到訂房系統核對客人訂單達到才可送
  minComplaints?: number // 最少抱怨次數：系統統計客人近 30 天被分類為「客訴/抱怨」的訊息數（含這則）達到才可送
  minStays?: number // 最少入住次數：系統在訂房系統找到這位旅客的入住次數達到才可送（2＝回訪客人）
}

export interface CsCampaignOffer {
  id: string
  name: string
  enabled: boolean
  offerType: 'nights_tiered' | 'percent' | 'fixed_amount' | 'custom'
  qualification: string
  tieredNightDiscounts?: number[]
  discountPercent?: number
  discountAmount?: number
  canStack?: boolean
  rulesNote: string
}

// ── Load CS knowledge base (unit_data[12]) + company data ────────────────────
export interface CsKnowledge {
  systemPrompt: string
  knowledgeBase: string
  escalationThreshold: 'medium' | 'high'
  replyLanguage: string
  bookingFlowEnabled: boolean
  csBookingMode: CsBookingMode
  officialBookingUrl: string
  paymentInfo: string
  bookingFlows: BookingFlowDef[]
  industry: string
  discountMaxPct: number
  discountGifts: CsGiftItem[]
  welcomeEsimCouponCode: string // 見面禮：有訂房的客人核對到有效訂單後自動送一組 eSIM 兌換碼（每筆入住一次，不佔贈品額度）
  pricingConfigs: PricingConfig[]
  csForms: CsChatForm[]
  corrections: string
  notifyWebhooks: NotifyWebhook[]
  contactPhone1: string
  contactPhone2: string
  aiSenderName?: string
  aiSenderIconUrl?: string
  campaignOffers?: CsCampaignOffer[]
  campaignOfferSource?: 'cs' | 'booking' | 'both'
}

export async function loadCsKnowledge(userId: string): Promise<CsKnowledge> {
  const supabase = getServiceClient()

  // Load most recently updated campaign unit_data[12]
  // 只取第 12 單元（客服設定），不整包讀 unit_data：每則訊息都會呼叫，整包讀是 Supabase 流量大宗
  const { data: unit12Rows } = await supabase.rpc('cs_campaign_unit12', { p_user_id: userId })
  const campaigns = ((unit12Rows ?? []) as { unit12: unknown; updated_at: string }[])
    .map(r => ({ unit_data: { 12: r.unit12 } as Record<string, unknown>, updated_at: r.updated_at }))

  let systemPrompt = ''
  let escalationThreshold: 'medium' | 'high' = 'high'
  let replyLanguage = 'auto'
  let bookingFlowEnabled = false
  let paymentInfo = ''
  let bookingFlows: BookingFlowDef[] = []
  let discountMaxPct = 0
  let discountGifts: CsGiftItem[] = []
  let welcomeEsimCouponCode = ''
  let notifyWebhooks: NotifyWebhook[] = []
  let contactPhone1 = ''
  let contactPhone2 = ''
  let aiSenderName = ''
  let aiSenderIconUrl = ''
  let campaignOffers: CsCampaignOffer[] = []
  let campaignOfferSource: 'cs' | 'booking' | 'both' = 'both'
  const knowledgeParts: string[] = []

  // CS 設定（systemPrompt、付款資訊、訂房流程等）優先採用包含完整知識庫（knowledgeBase）
  // 或設定最齊全的 campaign，避免多筆 campaign 各自局部覆寫或舊草稿蓋掉正式設定。
  let settingsLoaded = false
  const directKnowledgeParts: string[] = []
  const seenDirectKbs = new Set<string>()
  const fileParts: string[] = []
  const seenFiles = new Set<string>()

  let filesLoaded = false

  if (campaigns?.length) {
    // 排序：優先選有填寫直接知識庫、且提示詞/檔案最齊全的 campaign 來套用主設定；若分數相同以最新更新者（updated_at）優先
    const sortedForConfig = [...campaigns].sort((a, b) => {
      const uA = ((a.unit_data as Record<string, unknown>)?.[12] || {}) as Record<string, unknown>
      const uB = ((b.unit_data as Record<string, unknown>)?.[12] || {}) as Record<string, unknown>
      const scoreA = (uA.knowledgeBase ? 10000 : 0) + (String(uA.systemPrompt || '').length) + ((Array.isArray(uA.dialogueFiles) ? uA.dialogueFiles.length : 0) * 100)
      const scoreB = (uB.knowledgeBase ? 10000 : 0) + (String(uB.systemPrompt || '').length) + ((Array.isArray(uB.dialogueFiles) ? uB.dialogueFiles.length : 0) * 100)
      if (scoreB !== scoreA) return scoreB - scoreA
      return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
    })

    for (const camp of sortedForConfig) {
      const unit12 = (camp.unit_data as Record<string, unknown>)?.[12] as Record<string, unknown> | undefined
      if (!unit12) continue

      const hasContent = !!(unit12.systemPrompt || unit12.knowledgeBase
        || (Array.isArray(unit12.dialogueFiles) && unit12.dialogueFiles.length > 0))

      if (!settingsLoaded && hasContent) {
        if (unit12.systemPrompt) systemPrompt = String(unit12.systemPrompt)
        if (unit12.escalationThreshold) escalationThreshold = unit12.escalationThreshold as 'medium' | 'high'
        if (unit12.replyLanguage) replyLanguage = String(unit12.replyLanguage)
        if (unit12.bookingFlowEnabled) bookingFlowEnabled = Boolean(unit12.bookingFlowEnabled)
        if (unit12.paymentInfo) paymentInfo = String(unit12.paymentInfo)
        if (Array.isArray(unit12.bookingFlows)) bookingFlows = unit12.bookingFlows as BookingFlowDef[]
        if (typeof unit12.discountMaxPct === 'number') discountMaxPct = unit12.discountMaxPct
        if (Array.isArray(unit12.discountGifts)) discountGifts = unit12.discountGifts as CsGiftItem[]
        if (typeof unit12.welcomeEsimCouponCode === 'string') welcomeEsimCouponCode = unit12.welcomeEsimCouponCode.trim()
        if (Array.isArray(unit12.notifyWebhooks)) notifyWebhooks = unit12.notifyWebhooks as NotifyWebhook[]
        if (unit12.contactPhone1) contactPhone1 = String(unit12.contactPhone1)
        if (unit12.contactPhone2) contactPhone2 = String(unit12.contactPhone2)
        if (unit12.aiSenderName) aiSenderName = String(unit12.aiSenderName).trim()
        if (unit12.aiSenderIconUrl) aiSenderIconUrl = String(unit12.aiSenderIconUrl).trim()
        if (Array.isArray(unit12.campaignOffers)) campaignOffers = unit12.campaignOffers as CsCampaignOffer[]
        if (unit12.campaignOfferSource) campaignOfferSource = unit12.campaignOfferSource as 'cs' | 'booking' | 'both'
        settingsLoaded = true
      }

      // Direct text knowledge input（商家最高優先須知：以主專案最新輸入為準，避免被歷史舊設定反覆疊加）
      if (directKnowledgeParts.length === 0 && unit12.knowledgeBase) {
        const kbStr = String(unit12.knowledgeBase).trim()
        if (kbStr) {
          directKnowledgeParts.push(`【商家重點須知／直接輸入知識（最高優先回答依據）】\n${kbStr}`)
        }
      }

      // Dialogue files（CS 專用：以主專案最新檔案清單為準，若主專案已有設定檔案清單，就完全依其為主，避免舊專案已刪除的檔案被挖出來）
      if (!filesLoaded && Array.isArray(unit12.dialogueFiles)) {
        for (const f of unit12.dialogueFiles) {
          if (f.textContent && !seenFiles.has(f.name)) {
            seenFiles.add(f.name)
            fileParts.push(`【知識庫文件｜${f.name}】\n${f.textContent}`)
          }
        }
        filesLoaded = true
      }
    }
  }

  // Load pricing data from cs_data_sources
  const { data: pricingSources } = await supabase
    .from('cs_data_sources')
    .select('name, config')
    .eq('user_id', userId)
    .eq('type', 'json_pricing')
    .eq('enabled', true)

  const pricingConfigs: PricingConfig[] = []
  const pricingLines: string[] = []
  if (pricingSources?.length) {
    for (const src of pricingSources) {
      const cfg = src.config as Record<string, unknown>
      pricingConfigs.push(src.config as PricingConfig)
      pricingLines.push(`【定價資料：${src.name}】\n${JSON.stringify(cfg, null, 2)}`)
    }
  }

  // 自建表單：只載入有設定觸發關鍵字、啟用中、且今天有開放的表單
  // （沒有關鍵字的表單只能靠公開連結填寫；今天不開放的表單直接不讓 AI 知道，
  // 不會讓 AI 先問完一堆欄位才在最後才發現今天不能送——同一個場景要「某幾天用
  // 別的表單/別的通知對象」，就建多個表單、各自設定開放星期即可）
  const { data: formRows } = await supabase
    .from('cs_forms')
    .select('id, name, slug, fields, trigger_keywords, notify_target, available_weekdays, confirm_before_fields, pricing_rules')
    .eq('user_id', userId)
    .eq('enabled', true)
    .neq('trigger_keywords', '')
  const csForms = ((formRows ?? []) as (CsChatForm & { available_weekdays: number[] })[])
    .filter(f => isFormAvailableToday(f.available_weekdays))

  // 員工在工作台回報的「AI 回答修正」——授權協作者不用每次都經過 owner 本人處理，
  // 貼上錯誤回覆＋正確做法後立即生效，owner 事後可在工作台一鍵撤銷（見 cs_ai_corrections）
  const { data: correctionRows } = await supabase
    .from('cs_ai_corrections')
    .select('situation, wrong_reply, correct_guidance')
    .eq('user_id', userId)
    .eq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(30)
  const corrections = (correctionRows ?? []).length
    ? (correctionRows ?? []).map((c, i) =>
        `${i + 1}. 情境：${c.situation}\n   之前錯誤回覆：${c.wrong_reply}\n   正確做法：${c.correct_guidance}`,
      ).join('\n')
    : ''

  // Industry (for ticket/message records) — taken from the most recent data source
  const { data: industryRow } = await supabase
    .from('cs_data_sources')
    .select('industry')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  const industry = (industryRow?.industry as string) ?? 'homestay'

  // Load company data as fallback knowledge（公司資料主檔：mkt_brand / 門市 / 產品）
  const companyParts: string[] = []
  {
    const admin = createAdminClient()
    const cd = await loadCompanyProfile(admin, await dataOwnerOf(admin, userId), { productDescriptions: false })
    // Company FAQ files
    for (const f of cd.files ?? []) {
      if (f.textContent && !seenFiles.has(f.name)) {
        seenFiles.add(f.name)
        companyParts.push(`【公司資料｜${f.name}】\n${f.textContent}`)
      }
    }
    // Company info text
    const info = [
      cd.legalName ? `公司名稱：${cd.legalName}` : '',
      cd.companyName ? `品牌名稱：${cd.companyName}` : '',
      cd.description ?? '',
      cd.products ? `主要產品 / 服務：\n${cd.products}` : '',
      cd.branches?.length ? `門市：\n${cd.branches.map(b => `- ${b.name}${b.address ? `：${b.address}` : ''}${b.notes ? `（${b.notes}）` : ''}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n')
    if (info) companyParts.push(`【公司簡介】\n${info}`)
  }

  // 組合知識庫：直接輸入的重點須知/公告永遠放最頂端且不截斷；其他文件給予充裕的 35,000 字上限
  const directText = directKnowledgeParts.join('\n\n')
  const otherFilesText = [...fileParts, ...pricingLines, ...companyParts].join('\n\n').slice(0, 35000)
  const combinedKnowledgeBase = [directText, otherFilesText].filter(Boolean).join('\n\n')

  return {
    systemPrompt,
    knowledgeBase: combinedKnowledgeBase,
    escalationThreshold,
    replyLanguage,
    bookingFlowEnabled,
    csBookingMode: await getCsBookingMode(supabase, userId),
    officialBookingUrl: await getOfficialBookingUrl(supabase, userId),
    paymentInfo,
    bookingFlows,
    industry,
    discountMaxPct,
    discountGifts,
    welcomeEsimCouponCode,
    pricingConfigs,
    csForms,
    corrections,
    notifyWebhooks,
    contactPhone1,
    contactPhone2,
    aiSenderName: aiSenderName || undefined,
    aiSenderIconUrl: aiSenderIconUrl || undefined,
    campaignOffers: campaignOffers.length ? campaignOffers : undefined,
    campaignOfferSource,
  }
}

// ── Google Sheets + JSON Pricing query ───────────────────────────────────────

const NUMERIC_ORDER_RE = /(?<!\+)\b[1-9]\d{7,}\b/
// 手機號碼（09 開頭，可能有 +886/886 國碼、可能有 -／空白分隔），跟 NUMERIC_ORDER_RE
// 不會撞在一起（訂單號規則要求開頭 1-9 且無 0），可以放心並存判斷。
const PHONE_RE = /(?<!\d)(?:\+?886[-\s]?9\d{2}|09\d{2})[-\s]?\d{3}[-\s]?\d{3}(?!\d)/
// 訂房平台給客人看的訂單碼常常有英文字母前綴（例如易遊網「ORD0031572074」），既不是
// NUMERIC_ORDER_RE（純數字）也不是 NAME_ONLY_RE（純文字）——這種訊息以前完全沒有觸發
// 任何查詢，externalDataSection 維持空白，AI 在沒有任何系統資料的情況下自己編了一組
// 房號密碼給客人（真實案例：客人給「ORD0031572074」，AI 回「房號301,密碼2937#」，
// 兩者都是憑空捏造，真實資料完全不同）。加這條規則確保只要訊息長得像一組訂單代碼，
// 就算查不到系統裡的號碼，也會強制查一次、注入「查無資料」的誠實訊息，而不是放著讓
// AI 自由發揮。
const ALPHANUMERIC_ORDER_RE = /\b[A-Za-z]{2,8}[-\s]?\d{5,}\b/

// 客人只報「訂房大名」、沒給訂單號碼時，用來判斷「這則訊息本身像不像一個姓名」
// （中英文姓名、無問句、無多餘內容），搭配對話中出現訂單/訂房相關字眼才觸發查詢
const NAME_ONLY_RE = /^[A-Za-z一-鿿][A-Za-z一-鿿\s.'-]{1,39}$/
const BOOKING_INTENT_RE = /訂單|訂房|預訂|預定|入住|訂位|reservation|booking|大名|姓名/i
// 常見的簡短應答／確認詞——雖然符合 NAME_ONLY_RE（純文字、無數字），但客人回覆這些字時
// 絕對不是在報訂房姓名（常見情境：客服剛傳完付款帳號，客人回「OK」確認收到，卻被誤判成
// 姓名去查訂單，查無資料後 AI 講出「查無訂單編號為『OK』的資料」這種文不對題的回覆）
const NON_NAME_ACK_RE = /^(ok+|okay|k|kk|好|好的|好喔|好啊|嗯|嗯嗯|收到|了解|明白|知道了|謝謝|謝了|感謝|thanks?|thank\s*you|yes|yep|yeah|no|不用|不是|是的|是|對|對的|沒問題|可以|沒事|辛苦了)$/i

// ── 訂單號碼／手機號碼／訂房姓名任兩種方式都查無資料 → 真的建立工單通知專員 ──
// 之前的修法只讓 AI 引導客人「換個方式再查一次」，但客人如果換了方式仍然查無資料，
// 代表這真的需要人工協助（可能是系統資料沒建好），這時才真的建立工單通知專員，
// 不能讓客人一直被要求換方式、卻永遠等不到真人回覆。
// 真實案例：客人先給了電話（查無資料），後來又給了訂房平台訂單編號（也查無資料），
// 但因為他從沒有單獨傳過一則「只有姓名」的訊息（一直是「平台 XXX / 姓名 XXX」這種
// 複合格式），原本要求「訂單、電話、姓名三種都要各自失敗過一次」才建工單的條件永遠
// 湊不齊 name 這一種，導致系統無限迴圈地要求客人「換個方式再查一次」——甚至還會
// 要求客人重新提供「剛剛已經給過、已經查無資料」的同一組電話，讓客人以為 AI 完全沒
// 记住前面講過的話。改成只要有任兩種不同方式都失敗過，就視為已經充分嘗試、真的建
// 工單，不必湊滿三種。
type LookupKind = 'order' | 'phone' | 'name'

function classifyLookupKind(text: string, recentText: string): LookupKind | null {
  const t = text.trim()
  if (NUMERIC_ORDER_RE.test(t) || ALPHANUMERIC_ORDER_RE.test(t)) return 'order'
  if (PHONE_RE.test(t)) return 'phone'
  if (NAME_ONLY_RE.test(t) && !NON_NAME_ACK_RE.test(t) && BOOKING_INTENT_RE.test(recentText)) return 'name'
  return null
}

// 掃過去對話紀錄，找出客人「試過但查無資料」的識別方式種類（用查詢結果訊息裡
// 固定會出現的「查無」二字判斷該次查詢是否失敗）
function priorFailedLookupKinds(history: HistoryMsg[]): Set<LookupKind> {
  const kinds = new Set<LookupKind>()
  for (let i = 0; i < history.length; i++) {
    const m = history[i]
    if (m.role !== 'user') continue
    const recentText = history.slice(Math.max(0, i - 4), i).map(x => x.content).join('\n')
    const kind = classifyLookupKind(m.content, recentText)
    if (!kind) continue
    const nextAssistant = history[i + 1]
    if (nextAssistant?.role === 'assistant' && nextAssistant.content.includes('查無')) {
      kinds.add(kind)
    }
  }
  return kinds
}

// 三種方式都查無資料時才會呼叫——真的建立工單，之後才能讓 AI 誠實告知客人已建立工單
async function createExhaustedLookupTicket(
  userId: string, platform: string, customerId: string, industry: string, lastMessage: string, notifyWebhooks: NotifyWebhook[], history: HistoryMsg[] = [],
): Promise<void> {
  try {
    const { data: existing } = await getServiceClient()
      .from('cs_tickets')
      .select('id')
      .eq('user_id', userId).eq('from_id', customerId)
      .eq('intent', '查無資料人工協助')
      .in('status', ['open', 'in_progress'])
      .limit(1)
    if (existing?.length) return  // 已有未結工單，不重複建立
    const summary = await summarizeTicketReason('查無資料人工協助', history, lastMessage)
    await getServiceClient().from('cs_tickets').insert({
      user_id: userId, industry, platform, from_id: customerId,
      subject: '客人訂單號碼/手機號碼/訂房姓名皆查無資料',
      description: `${summary ? `摘要：${summary}\n\n` : ''}客人依序嘗試訂單號碼、手機號碼、訂房姓名三種方式查詢，系統都查無對應資料，需要專員人工協助核對。\n\n最後一則訊息：${lastMessage.slice(0, 300)}`,
      priority: 'high', intent: '查無資料人工協助',
    })
    dispatchTicketNotify(notifyWebhooks, { platform, customerId, industry }, `🔔 客人訂單號碼/手機號碼/訂房姓名皆查無資料：\n\n${lastMessage.slice(0, 300)}`)
  } catch { /* 不中斷主流程 */ }
}

// 客人身分事實（訂單號碼/電話/訂房大名）在「查詢成功比對到訂單」的當下直接記住，
// 供之後對話（甚至是之後開的新對話）直接引用，不用每次都重新要求客人提供已經核對
// 過的資訊——真實案例：客人已核對過的姓名/電話，換一則訊息或隔一段時間再問，AI
// 又從頭問一次，客人會覺得完全沒被記住。fire-and-forget，不影響主流程。
async function saveConfirmedFacts(
  userId: string, platform: string, customerId: string, industry: string,
  facts: Record<string, any>,
): Promise<void> {
  try {
    const sb = getServiceClient()
    const { data: existing } = await sb
      .from('cs_customers')
      .select('facts, name')
      .eq('user_id', userId).eq('platform', platform).eq('from_id', customerId).eq('industry', industry)
      .maybeSingle()
    const merged = { ...(existing?.facts as Record<string, any> | null ?? {}), ...facts }
    const confirmedName = typeof facts.confirmedName === 'string' && facts.confirmedName.trim() ? facts.confirmedName.trim() : null
    const nameToSet = confirmedName || existing?.name || null
    await sb.from('cs_customers').upsert({
      user_id: userId, platform, from_id: customerId, industry, facts: merged,
      ...(nameToSet ? { name: nameToSet } : {}),
      last_message_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,platform,from_id,industry' })
  } catch { /* 不中斷主流程 */ }
}

async function queryDataSources(userId: string, message: string, bookingFlowEnabled = false, sheetOpts: SheetQueryOpts = {}, hasImage = false): Promise<string> {
  const supabase = getServiceClient()
  let sources: Array<{ type: string; name: string; config: unknown }> | null = null
  try {
    const { data } = await supabase
      .from('cs_data_sources')
      .select('*')
      .eq('user_id', userId)
      .eq('enabled', true)
    sources = data
  } catch (err) {
    // 資料來源查詢失敗不該讓整個客服回覆失敗，跳過外部資料、照常用知識庫回覆
    console.error('[cs-webhook] queryDataSources failed:', err)
    return ''
  }

  if (!sources?.length) return ''
  const results: string[] = []

  // ── FAQ 知識庫注入 ──
  const faqSource = sources.find(s => s.type === 'faq')
  if (faqSource?.config) {
    const items = (faqSource.config as { items?: { q: string; a: string; keywords: string[] }[] }).items ?? []
    const msgLower = message.toLowerCase()
    // 客人只傳照片時沒有文字可比對關鍵字，改帶入問題描述有標註「照片」的條目（例如傳水壺、周邊環境照片）
    const matched = items.filter(item =>
      item.keywords?.some(kw => kw.trim() && msgLower.includes(kw.trim().toLowerCase())) ||
      (hasImage && item.q?.includes('照片'))
    )
    if (matched.length > 0) {
      results.push(`【FAQ 知識庫（以下是經過人工確認的標準答案，遇到類似問題時直接引用）】\n` +
        matched.map(item => `Q: ${item.q}\nA: ${item.a}`).join('\n\n'))
    }
  }

  await Promise.all(sources.map(async (src) => {
    let result: string | null = null
    if (src.type === 'source_prefs' || src.type === 'faq' || src.type === 'breakfast_webhook') {
      return // 只是偏好設定/由別處處理，非一般表格查詢資料來源
    } else if (src.type === 'json_pricing') {
      // 預訂流程開啟時直接注入所有定價模組，不依賴訊息關鍵字觸發
      result = bookingFlowEnabled
        ? formatPricingForAI(src.name, src.config as PricingConfig)
        : queryJsonPricing(src.name, src.config as PricingConfig, message)
    } else if (isSheetSource(src)) {
      result = await queryGoogleSheet(src.config as SheetConfig, message, sheetOpts)
    }
    if (result) results.push(result)
  }))
  if (!results.length) return ''
  const hasPricing = sources.some(s => s.type === 'json_pricing' && results.some(r => r.includes(s.name)))
  return `\n\n【外部資料查詢結果】\n${results.join('\n\n')}\n${hasPricing ? '計算價格時請逐步列式，嚴格使用以上定價表數字，不得估算。' : '請根據以上資料回覆客戶，資料中沒有的欄位請勿捏造。'}`
}

// ── Sales context: availability + urgency, closing toolkit, social proof ──────
// Mirrors the cs-chat sandbox so live customers get the same business-minded behavior.
async function buildSalesContext(
  userId: string,
  discountMaxPct: number,
  discountGifts: CsGiftItem[],
  discountAlreadyOffered: boolean,
  campaignOffers?: CsCampaignOffer[],
  campaignOfferSource: 'cs' | 'booking' | 'both' = 'both',
  verifiedStay: VerifiedStay | null = null,
  priorComplaints: number | null = null,
  guestStays: number | null = null,
): Promise<string> {
  const supabase = getServiceClient()
  const sections: string[] = []

  // Active campaign & subsidy offers (CS 自訂活動 vs Booking 訂房活動)
  const offerLines: string[] = []

  // 1. CS 客服自訂活動 (當模式為 'cs' 或 'both')
  if (campaignOfferSource === 'cs' || campaignOfferSource === 'both') {
    const activeOffers = (campaignOffers ?? []).filter(o => o.enabled)
    if (activeOffers.length > 0) {
      offerLines.push('【CS 客服促銷／補助活動（若客問優惠、補助或計算房價時主動說明與折抵）】')
      for (const off of activeOffers) {
        offerLines.push(`▸ 活動名稱：${off.name}（${off.canStack ? '可與其他優惠/早鳥疊加併用' : '不可疊加，採二擇一最優原則'}）`)
        if (off.qualification) offerLines.push(`  適用資格與對象：${off.qualification}`)
        if (off.offerType === 'nights_tiered' && off.tieredNightDiscounts?.length) {
          const tieredDesc = off.tieredNightDiscounts.map((amt, idx) => `第 ${idx + 1} 晚折抵 $${amt.toLocaleString()} 元`).join('，')
          offerLines.push(`  折扣計算方式：連住每晚階梯折抵（${tieredDesc}）`)
        } else if (off.offerType === 'percent' && off.discountPercent) {
          offerLines.push(`  折扣計算方式：享 ${10 - off.discountPercent / 10} 折優惠（折抵 ${off.discountPercent}%）`)
        } else if (off.offerType === 'fixed_amount' && off.discountAmount) {
          offerLines.push(`  折扣計算方式：單筆固定折抵 $${off.discountAmount.toLocaleString()} 元`)
        } else {
          offerLines.push(`  折扣計算方式：自訂方案`)
        }
        offerLines.push(`  優惠疊加原則：${off.canStack ? '本活動允許與其他促銷折扣、早鳥特惠或折扣碼同時累加折抵' : '本活動不可與其他早鳥或促銷折扣同時併用（客人可選最優惠的一種專案）'}`)
        if (off.rulesNote) offerLines.push(`  活動規則與限制：${off.rulesNote}`)
      }
    }
  }

  // 2. Booking 訂房系統活動 (當模式為 'booking' 或 'both')
  if (campaignOfferSource === 'booking' || campaignOfferSource === 'both') {
    try {
      const [rulesRes, promosRes] = await Promise.all([
        supabase.from('pricing_rules').select('name, rule_type, adjustment_type, adjustment_value, conditions, can_stack').eq('user_id', userId).eq('enabled', true),
        supabase.from('promo_codes').select('code, name, type, value, min_nights, can_stack').eq('user_id', userId).eq('enabled', true),
      ])
      const bRules = rulesRes.data ?? []
      const bPromos = promosRes.data ?? []
      if (bRules.length > 0 || bPromos.length > 0) {
        offerLines.push('\n【Booking 訂房系統動態優惠（早鳥／晚鳥與促銷代碼）】')
        // 訂房系統的定價規則：正數＝加價、負數＝折扣（見 lib/booking/pricing.ts）。週末／假日／季節／住房率是房價本身的
        // 價差，不是優惠；只有早鳥（early_bird）與臨時訂／晚鳥（advance_booking）且為負數的才是折扣。
        // 真實案例：「假日 +1,100」「周六 +900」原本全被寫成「折抵 $1100 元」，AI 回客人「週末優惠折抵 1,100 元，總金額 1,800 元」。
        for (const r of bRules) {
          const v = Number(r.adjustment_value)
          if (!(v < 0) || (r.rule_type !== 'early_bird' && r.rule_type !== 'advance_booking')) continue
          const off = Math.abs(v)
          const adj = r.adjustment_type === 'percent' ? `打 ${Math.round(100 - off) / 10} 折（減 ${off}%）` : `每晚折抵 $${off} 元`
          const days = (r.conditions as Record<string, unknown>)?.days_before as number | undefined
          const cond = r.rule_type === 'early_bird'
            ? `（入住前 ${days ?? 90} 天以上預訂）`
            : (days ? `（入住前 ${days} 天內預訂）` : '（入住當天預訂）')
          const stackNote = r.can_stack ? '【可與其他優惠/代碼疊加】' : '【單獨適用，不可疊加】'
          offerLines.push(`▸ 訂房特惠：${r.name} - ${adj} ${cond} ${stackNote}`)
        }
        offerLines.push('（週末、假日、旺季的價格差異是房價本身，不是優惠或折抵，絕對不可以說成「週末優惠」「假日折抵」；房價以系統精算房價為準）')
        for (const p of bPromos) {
          const discount = p.type === 'percent' ? `享 ${10 - (p.value / 10)} 折` : `折抵 $${p.value} 元`
          const stackNote = p.can_stack ? '【可與其他優惠疊加】' : '【單獨適用，不可疊加】'
          offerLines.push(`▸ 訂房優惠碼：【${p.code}】${p.name ? `（${p.name}）` : ''} - ${discount}${p.min_nights > 1 ? `，需滿 ${p.min_nights} 晚` : ''} ${stackNote}`)
        }
      }
    } catch {
      // ignore
    }
  }

  if (offerLines.length > 0) {
    offerLines.push('\n計算與應對守則：')
    offerLines.push('1. 當客人詢問「國旅補助」、「有沒有優惠」、「連住有沒有打折」或詢問房價時，主動告知上述正在進行中的補助/優惠活動。')
    offerLines.push('2. 計算總價時，以房價定價為基準，嚴格依照各活動設定之折抵金額與「是否可疊加」規則進行計算：若標註「可疊加」則可合併折抵；若標註「不可疊加」則採二擇一最優惠金額折抵，並清楚向客人列出原價、各項折抵與實付金額。')
    offerLines.push('3. 喬民宿適用當期國旅補助（合法旅宿），依規定於入住時出示身分證件正本現場核銷。')
    sections.push(offerLines.join('\n'))
  }

  // Property availability + gentle urgency (homestay; empty for other industries)
  try {
    const { data: properties } = await supabase
      .from('properties').select('id, name, description, max_guests, base_price, extra_guest_fee, max_extra_beds, extra_bed_fee, dynamic_pricing_enabled')
      .eq('user_id', userId).eq('status', 'active')
    if (properties?.length) {
      const today = new Date().toISOString().slice(0, 10)
      const future = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10)
      const [{ data: bookings }, { data: blockedRows }] = await Promise.all([
        supabase.from('bookings').select('property_id, guest_name, check_in, check_out, status, num_guests')
          .eq('user_id', userId).in('status', ['confirmed', 'pending'])
          .gte('check_out', today).lte('check_in', future),
        supabase.from('blocked_dates').select('property_id, date')
          .eq('user_id', userId).gte('date', today).lte('date', future),
      ])
      // 關房/平台鎖房的夜晚（owner_block 或 OTA iCal 封鎖）→ 同樣不可售
      const closedByProp = new Map<string, Set<string>>()
      for (const b of (blockedRows ?? []) as Array<{ property_id: string | null; date: string }>) {
        if (!b.property_id) continue
        let set = closedByProp.get(b.property_id)
        if (!set) { set = new Set(); closedByProp.set(b.property_id, set) }
        set.add(b.date)
      }
      const lines = ['【房源與價目／訂單狀況（系統即時資料，報價一律以此為準）】']
      for (const p of properties) {
        const feeNote = p.extra_guest_fee ? `，超過加收 $${Number(p.extra_guest_fee).toLocaleString()}/人/晚` : ''
        const bedNote = p.max_extra_beds > 0 ? `，可加床最多 ${p.max_extra_beds} 床${p.extra_bed_fee ? `（$${Number(p.extra_bed_fee).toLocaleString()}/床/晚）` : ''}` : ''
        const dynNote = p.dynamic_pricing_enabled ? '（假日/特定日期價格另計，請客人提供入住日期以精算實際房價）' : ''
        lines.push(`\n▸ ${p.name}${p.description ? `（${p.description}）` : ''}，最多 ${p.max_guests ?? '—'} 人，基本價 $${p.base_price ?? '—'}/晚${feeNote}${bedNote}${dynNote}`)
        const pB = (bookings ?? []).filter(b => b.property_id === p.id)
        const closed = [...(closedByProp.get(p.id) ?? [])].sort()
        if (!pB.length && !closed.length) lines.push('  近90天無訂單，全部可訂')
        else {
          // 展開成「已佔用的每一晚」清單，而不是丟原始 check_in~check_out 區間讓 AI 自己判斷
          // 重疊——退房當天算不算佔用是常見的邊界誤判，曾經導致 AI 把當天退房的空房誤判成
          // 已訂滿、把真正入住中的房間誤判成空房，直接讓客人跑掉。
          lines.push('  已佔用/關閉的夜晚（退房當天不算佔用，當天仍可入住新客）：')
          pB.forEach(b => {
            const nights: string[] = []
            const d = new Date(`${b.check_in}T00:00:00`)
            const end = new Date(`${b.check_out}T00:00:00`)
            while (d < end) { nights.push(d.toISOString().slice(0, 10)); d.setDate(d.getDate() + 1) }
            lines.push(`    ${nights.join('、')}（${b.guest_name}，${b.num_guests}人，${b.status}）`)
          })
          if (closed.length) lines.push(`    ${closed.join('、')}（房東關房／平台鎖房，不可售）`)
        }
      }
      lines.push('\n判斷是否可訂：只要客人詢問的每一晚住宿日期，都沒有出現在該房型上方的「已佔用/關閉的夜晚」清單裡，就可以接受；只要有任一晚出現在清單裡（含關房），該房型當次就不可訂。不要自己判斷日期區間是否重疊，直接比對日期是否在清單中即可。')
      lines.push('若所詢問日期可訂，主動說「目前還有空房，假日訂單通常很快就滿，需要的話可以先幫您確認」以製造溫和緊迫感。')
      sections.push(lines.join('\n'))
    }
  } catch { /* 不中斷主流程 */ }

  // Closing toolkit (discounts / gifts) —— 整個對話最多只能主動提供一次，真實案例：
  // 客人在同一次對話裡分兩次表達價格不滿（第一次擔心暈船、第二次抱怨長輩票價變貴），
  // AI 依規則兩次都各自送出一次優惠（折價券 + 再折現金），把整趟行程的利潤折光，
  // 因為規則本身沒有記錄「這次對話是否已經給過優惠」。現在用 cs_customers.discount_offered_at
  // 這個實際欄位擋住第二次，而不是只靠提示詞叫 AI 自己記得。
  const giftList = discountGifts ?? []
  if (discountMaxPct > 0 || giftList.length) {
    if (discountAlreadyOffered) {
      sections.push('【促成/賠禮工具箱——這位客人這次對話已經拿過優惠或贈品了】絕對不可以再提供任何折扣或贈品，就算客人又表達不滿或抱怨也一樣；只能同理客戶的感受、用非金錢方式回應（例如強調品質、服務保證、解答疑慮），不要提到「已經用完優惠額度」這類會讓客人追問的說法，自然地把話題帶回行程本身。')
    } else {
      const giftLines = giftList.length
        ? giftList.map(g => `• ${g.name}${g.situation ? `（適用情境：${g.situation}）` : ''}${g.minNights ? `（限住宿滿 ${g.minNights} 晚：${verifiedStay ? `系統已到訂房系統核對這位客人的訂單為 ${verifiedStay.checkIn} 入住、${verifiedStay.checkOut} 退房，共 ${verifiedStay.nights} 晚，${verifiedStay.nights >= g.minNights ? '符合條件' : '未達條件，絕對不可以送這項'}` : '系統還沒核對到這位客人的訂單，不可以送這項；客人提到續住或住幾晚時，先請客人提供訂單號碼或訂房手機，系統核對訂單晚數後才能送，不能只憑客人自己說的晚數'}）` : ''}${g.minStays ? `（限第 ${g.minStays} 次以上入住的回訪客人：${guestStays ? `系統在訂房系統找到這位客人共入住 ${guestStays} 次，${guestStays >= g.minStays ? '符合條件' : '未達條件，絕對不可以送這項'}` : '系統還沒核對到這位客人的訂房紀錄，不可以送這項；不能只憑客人自己說住過，要先請客人提供訂單號碼或訂房手機，系統核對後才能送'}）` : ''}${g.minComplaints ? `（限客人抱怨滿 ${g.minComplaints} 次才可送：系統統計這位客人近 30 天已抱怨 ${priorComplaints ?? 0} 次（不含這則）${(priorComplaints ?? 0) + 1 >= g.minComplaints ? '，這則如果也是抱怨就符合條件' : '，這則就算也是抱怨仍未達條件，絕對不可以送這項，也不要跟客人提到抱怨次數'}）` : ''}${g.esimCouponCode ? `（eSIM 贈品：選這項時，不要自己編兌換碼，在回覆中要放兌換碼的地方原樣寫 <<<ESIM_GIFT:${g.id}>>>，系統會換成客人專屬兌換碼與兌換網址）` : ''}`).join('\n')
        : ''
      const lines = ['【促成/賠禮工具箱——整個對話最多主動提供一次，用過就不能再用；折扣跟贈品絕對不會同時給，一次只能選一種】']
      lines.push('\n情境一・成交前客人對價格猶豫或嫌貴：客人第一次表現出價格猶豫或不滿就要主動提出，不要等客人講第二次才給——包括但不限於「有點貴」「我再想想」「考慮看看」「太貴了」「能不能便宜一點」「以前/之前訂比較便宜」「怎麼差那麼多」「別家比較便宜」等任何對價格表達疑慮或比較的說法，只要客人在問完價格後表達了「不滿意/意外/猶豫」的情緒，就算沒有用到上面例句的字眼，也要主動提出優惠，不要只顧著解釋定價邏輯而不提供優惠。')
      if (discountMaxPct > 0) lines.push(`可從以下擇一提供：折扣最多 ${discountMaxPct}% off（算出折後金額告知客人，客人確認則生效），或下面贈品清單中情境相符的一項——兩者只能選一個，不可以「折扣完再送贈品」或「送贈品又打折」。`)
      else if (giftList.length) lines.push('可從下面贈品清單中挑一項情境相符的送給客人。')
      if (giftList.length) { lines.push('\n情境二・客人已完成消費／入住後客訴或表達不開心（跟價格無關，是抱怨體驗、服務、房況等）：客人已經付款/入住，不適用折扣，只能從下面贈品清單挑一項情境最相符的當賠禮致歉，絕對不可以提供折扣。'); lines.push('\n贈品清單（依情境描述挑選最合適的一項，沒有完全符合的情境也可挑最接近的）：'); lines.push(giftLines)
        if (giftList.some(g => g.esimCouponCode)) lines.push('\n標有「eSIM 贈品」的項目，除了上面兩種情境，客人狀況符合該項「適用情境」描述時也可以送出（同樣整個對話只送一次）；送出時一定要用 <<<ESIM_GIFT:id>>> 標記，絕對不可以自己編兌換碼或優惠碼。') }
      lines.push('\n優惠確認後必須在最終訂單確認清單中標注（例：含免費早餐 / 享9折優惠）')
      lines.push('\n【重要】上面兩種情境合計整個對話只能觸發一次——一旦你在這則回覆裡真的提出折扣或贈品（不論是情境一或情境二），就要在回覆最後另起一行，原樣輸出（客人看不到，系統會自動移除）：\n<<<DISCOUNT_OFFERED>>>\n如果只是在解釋定價、同理客人感受，還沒有真正給出優惠或贈品，就不要輸出這行。')
      sections.push(lines.join('\n'))
    }
  }

  // Reviews / social proof
  try {
    const { data: topReviews } = await supabase
      .from('reviews').select('guest_name, platform, rating, comment')
      .eq('user_id', userId).not('comment', 'is', null).gte('rating', 8)
      .order('rating', { ascending: false }).limit(4)
    const valid = (topReviews ?? []).filter(r => r.comment && r.comment.length > 10)
    if (valid.length) {
      const PLAT: Record<string, string> = {
        booking_com: 'Booking.com', agoda: 'Agoda', airbnb: 'Airbnb', google: 'Google',
        trip_com: 'Trip.com', asiayo: 'AsiaYo', tripadvisor: 'TripAdvisor', manual: '旅客',
      }
      sections.push('【客人真實好評（社會證明）——客人猶豫或詢問品質時自然引用，勿一次全部列出】\n' +
        valid.map(r => `${r.guest_name}（${PLAT[r.platform] ?? r.platform}）：「${r.comment!.slice(0, 80)}」⭐ ${r.rating}/10`).join('\n'))
    }
  } catch { /* 不中斷主流程 */ }

  return sections.length ? '\n\n' + sections.join('\n\n') : ''
}

// ── Build booking flow system prompt ─────────────────────────────────────────
// ── Server-side booking completion → inject payment only when all steps done ──
// Mirrors cs-chat's gating so the live (webhook) path never reveals the payment
// account before the booking is genuinely complete.
function detectBookingCompletion(flows: BookingFlowDef[], history: HistoryMsg[], message: string, defaultPayment: string, mode: CsBookingMode): string {
  if (!flows.length) return ''
  const allMessages = [...history, { role: 'user' as const, content: message }]
  const userMsgs = allMessages.filter(m => m.role === 'user').map(m => m.content)
  const userTexts = userMsgs.join('\n')
  const userTurns = userMsgs.length
  const assistantTexts = allMessages.filter(m => m.role === 'assistant').map(m => m.content).join('\n')
  const DATE_RE = /[0-9]{1,2}\s*月|[0-9]{4}[\/\-][0-9]{1,2}[\/\-][0-9]{1,2}|(?<![0-9])[0-9]{1,2}[\/\-][0-9]{1,2}(?![0-9])/
  const looksLikeName = (s: string) => { const t = s.trim(); return t.length >= 2 && t.length <= 12 && !/[0-9@]/.test(t) && /^[\p{L}·\s]+$/u.test(t) }
  const det: Record<string, () => boolean> = {
    headcount:     () => /[0-9一二三四五六七八九十]+\s*(大人|成人|小孩|嬰兒|位|人)/.test(userTexts),
    passenger_id:  () => /[A-Za-z][0-9]{9}/.test(userTexts),
    phone:         () => /0[0-9]{8,9}/.test(userTexts),
    date_depart:   () => DATE_RE.test(userTexts),
    date_checkin:  () => DATE_RE.test(userTexts),
    date_checkout: () => DATE_RE.test(userTexts) && userTurns > 2,
    timeslot:      () => /[0-9]{1,2}[:：點時]/.test(userTexts),
    booker_name:   () => userMsgs.some(looksLikeName),
    email:         () => /@/.test(userTexts),
    plate:         () => /[A-Z0-9]{4,8}/.test(userTexts),
    special_req:   () => true,
    quote:         () => /\$[0-9,，]+|[0-9,，]+\s*(元|元整)/.test(assistantTexts),
    product:       () => userTurns > 1,
  }
  for (const flow of flows) {
    const kws = flow.triggerKeywords.split(',').map(k => k.trim())
    if (!kws.some(kw => kw && userTexts.toLowerCase().includes(kw.toLowerCase()))) continue
    const requiredStepCount = flow.steps.filter(s => s !== 'special_req').length
    const done = userTurns >= requiredStepCount && flow.steps.every(s => det[s] ? det[s]() : true)
    if (done) {
      // 不代訂的住宿訂房：只列清單與總金額讓客人確認，不給付款資訊
      if (mode === 'refer' && flow.steps.some(s => s === 'date_checkin' || s === 'date_checkout')) {
        return `\n\n【系統偵測：所有預訂步驟已完成——立即執行】\n你的下一則回覆必須：\n第一行「好的！以下是您的預訂內容：」\n接著逐行列出所有已收集資料（含入住、退房日期）與總金額\n禁止提供任何付款帳號或付款方式\n最後一行「以上資訊是否正確？」`
      }
      const payment = (flow.paymentInfo || defaultPayment || '').trim()
      return `\n\n【系統偵測：所有預訂步驟已完成——立即執行】\n你的下一則回覆必須：\n第一行「好的！以下是您的預訂確認：」\n接著逐行列出所有已收集資料與總金額\n接著原文輸出以下付款資訊（禁止修改或省略）：\n${payment || '（付款方式請聯繫工作人員確認）'}${mode === 'manual' ? `\n接著一行「以上資訊是否正確？」\n最後一行「${BOOKING_HUMAN_CONFIRM_NOTICE}」` : '\n最後一行「以上資訊是否正確？」'}`
    }
  }
  return ''
}

// ── 出海行程/票券預訂資料收集完成偵測 → 自動要求全額預付並給予帳號 ──
function detectTourBookingCompletion(
  history: HistoryMsg[],
  message: string,
  defaultPayment: string,
  customerFacts?: Record<string, any>
): string {
  const allMessages = [...history, { role: 'user' as const, content: message }]
  const userTexts = allMessages.filter(m => m.role === 'user').map(m => m.content).join('\n')

  // 出海/船班關鍵字
  const TOUR_RE = /401|賞鯨|二合一|三合一|繞島|登島|牛奶湖|龜山島/
  if (!TOUR_RE.test(userTexts) && !TOUR_RE.test(String(customerFacts?.tour || ''))) return ''

  // 已付款或已回報匯款截圖 → 不重複發動要款指令
  const PAID_RE = /已匯款|已轉帳|匯款完成|付款完成|截圖|已付|請查收/
  if (PAID_RE.test(message) || customerFacts?.paymentStatus) return ''

  // 助手最近一兩則是否已提供匯款帳號
  const lastAssistantMsgs = allMessages.filter(m => m.role === 'assistant').slice(-2).map(m => m.content).join('\n')
  const paymentDigits = (defaultPayment || '').match(/\d{6,}/)?.[0]
  if ((paymentDigits && lastAssistantMsgs.includes(paymentDigits)) || /匯款帳號|請匯款至|末五碼/.test(lastAssistantMsgs)) {
    return '' // 剛給過帳號，不重複覆蓋
  }

  // 檢查預訂所需資訊是否齊全
  const DATE_RE = /[0-9]{1,2}\s*月|[0-9]{4}[\/\-][0-9]{1,2}[\/\-][0-9]{1,2}|(?<![0-9])[0-9]{1,2}[\/\-][0-9]{1,2}(?![0-9])/
  const hasDate = DATE_RE.test(userTexts) || !!customerFacts?.tourDate

  const hasHeadcount = /[0-9一二三四五六七八九十]+\s*(位|人|名)/.test(userTexts) || !!customerFacts?.tourHeadcount

  let hasParticipants = /[A-Za-z][0-9]{9}/.test(userTexts)
  if (!hasParticipants && customerFacts?.participants) {
    try {
      const parts = typeof customerFacts.participants === 'string' ? JSON.parse(customerFacts.participants) : customerFacts.participants
      if (Array.isArray(parts) && parts.length > 0) hasParticipants = true
    } catch {}
  }

  const hasPhone = /0[0-9]{8,9}/.test(userTexts) || !!customerFacts?.phone

  if (hasDate && hasHeadcount && hasParticipants && hasPhone) {
    const payment = (defaultPayment || '').trim()
    return `\n\n【系統偵測：出海/船班行程預訂資料已齊全——最高優先：立即主動要求付款】\n所有預訂資料（行程、出發日期、班次、人數、參加者投保名單、電話）皆已收集齊全！\n你的下一則回覆【必須且只能】：\n1. 第一行告知預訂確認：「好的！以下是您的預訂明細：」\n2. 列出行程方案、出發日期與班次、參加人數、所有參加者姓名\n3. 計算並列出總金額，並【明確說明：搭船出海行程（龜山島、401高地、賞鯨等）因船公司劃位班次與投保名額規範，一律 100% 全額預付，不收訂金！】\n4. 原文提供以下匯款帳號：\n${payment}\n5. 提醒匯款後請提供「帳號末五碼」，以便管家人工核對入帳並完成劃位保險！\n【死命令】絕對禁止在此時詢問停車位、早餐、路線或閒聊！第一優先務必引導客人付款！`
  }

  return ''
}

// ── 自建表單（cs_forms）CS 對話內問答 ─────────────────────────────────────────
// 表單欄位是商家自訂、無固定語意（不像 bookingFlows 的 product/date/headcount 等
// 固定欄位可以用正則抽取），所以改用「AI 自己在回覆最後標記已收集完成」的方式，
// 而不是 detectBookingCompletion 那種伺服器端正則偵測。標記客人看不到，送出前會被移除。
const FORM_SUBMIT_RE = /\n*<<<FORM_SUBMIT:(\{[\s\S]*?\})>>>\n*/

// 促成工具箱標記——AI 這則回覆真的有給折扣/贈品時才會輸出，用來讓伺服器記住
// 「這位客人這次對話已經拿過優惠」，下一輪起擋掉促成工具箱，不能靠 AI 自己記得
// （見 buildSalesContext 註解：真實案例客人分兩次抱怨，AI 兩次都各自給了優惠）
const DISCOUNT_OFFERED_RE = /\n*<<<DISCOUNT_OFFERED>>>\n*/

function extractDiscountOffered(reply: string): { visibleReply: string; offered: boolean } {
  const offered = DISCOUNT_OFFERED_RE.test(reply)
  return { visibleReply: offered ? reply.replace(DISCOUNT_OFFERED_RE, '').trim() : reply, offered }
}

function buildFormsSection(forms: CsChatForm[]): string {
  if (!forms.length) return ''
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? ''
  const list = forms.map(f => {
    const kws = f.trigger_keywords.split(',').map(k => k.trim()).filter(Boolean).join('、')
    const fieldLines = f.fields.map(field => {
      const opt = field.options?.length ? `，選項：${field.options.join('、')}` : ''
      return `  - id="${field.id}" ${field.label}${field.required ? '（必填）' : '（選填）'}${opt}`
    }).join('\n')
    const confirmNote = f.confirm_before_fields
      ? `開始問欄位之前：如果同一件事上方知識庫另外還列了其他替代方案或選項（例如同一個需求有兩種不同的滿足方式），要先把選項列給客人選、確認客人明確選的是這個表單對應的方案，才能開始依序問欄位；客人選的是其他替代方案，就依知識庫內容回答，不要問這裡的欄位。如果知識庫沒有列出替代方案，可以直接開始問欄位，不用多問一輪。`
      : `這個表單不用先確認替代方案，客人提到觸發字詞就可以直接依序開始問下面的欄位。`
    const linkNote = appUrl ? `這個表單的公開填寫連結是：${appUrl}/f/${f.slug}——客人如果想要自己點連結填寫（而不是在對話裡一題一題回答），或明確要求「給我連結/網址」，可以直接照抄提供這個連結，不用只靠對話問欄位這一種方式。` : ''
    const rules = f.pricing_rules ?? []
    const pricingNote = rules.length
      ? '\n這個表單的價格調整規則（欄位答案符合條件時，算總價要照著加價或折扣，多條都符合就依序全部套用）：\n' +
        rules.map(r => {
          const field = f.fields.find(fd => fd.id === r.fieldId)
          const fieldLabel = field?.label ?? r.fieldId
          const verb = r.adjustmentType === 'surcharge' ? '加價' : '折扣'
          const amountStr = r.amountType === 'percent' ? `${r.amount}%` : `$${r.amount.toLocaleString()}`
          return `  - 當「${fieldLabel}」的回答包含「${r.matchValue}」時，${verb} ${amountStr}${r.note ? `（${r.note}）` : ''}`
        }).join('\n')
      : ''
    return `【表單：${f.name}】(formId="${f.id}")\n觸發：客人提到「${kws}」等字詞時可能想使用這個表單。${confirmNote}${linkNote ? `\n${linkNote}` : ''}\n一次只問一個欄位，已回答的不要重複問：\n${fieldLines}${pricingNote}`
  }).join('\n\n')

  // 真實案例：早餐表單「房號」欄位是下拉選單（列出 5 個房型），客人整棟包下、
  // 10 位大人一起訂早餐（不屬於任何單一房號），AI 卻堅持要客人從選項裡選一個
  // 「代表房號」，客人已經明確說「包棟」了，AI 還是聽不懂、無限迴圈追問，最後
  // 只能真人介入手動下單。選項清單是商家預設的常見情境，不是客人回答的唯一
  // 合法範圍——客人的回答只要清楚對應到這個欄位在問的事，就算不在選項清單裡
  // （例如「包棟」「都可以」「以上皆是」這類不屬於單一選項的合理答案），也要
  // 直接採用客人原本的說法記錄下來，不能為了「一定要選單裡的其中一個」而卡住
  // 不放，讓客人重複解釋同一件事。
  const outOfListNote = `\n\n選項清單是商家列出的常見情境，不是客人唯一能選的範圍：客人的回答只要清楚對應到該欄位在問的事，即使不在選項清單裡（例如「包棟」「都可以」這類不屬於單一選項的合理答案），也要直接照客人原本的說法記錄，不要因為答案不在清單裡就重複追問或卡住。`

  return `\n\n【自建表單問答——比照下方規則執行】
${list}${outOfListNote}

當上面某個表單的所有「必填」欄位都已在對話中得到客人明確回答後：
1. 先用一句自然的話回覆客人（例如「已收到，謝謝您！」），不要提到「表單」「系統」「標記」等字眼
2. 接著另起一行，原樣輸出（客人看不到這行，系統會自動移除，格式不可更動）：
<<<FORM_SUBMIT:{"formId":"對應的 formId","answers":{"欄位id":"客人的回答"}}>>>
必填欄位尚未問完前，絕對不可輸出這行；不同表單一次只處理一個。

表單只要已經開始問（有任一欄位得到回答），就算「進行中」，在必填欄位問完、輸出上面那行標記之前：
- 絕對不能用「已幫您記下/已登記/已完成/已為您安排/已收到您的訂單」這類讓客人以為已經送出成功的說法，要讓客人清楚知道還缺哪個必填欄位、還沒有完成。
- 客人中途問了不相關的問題或切換話題（例如問停車、問行李寄放、問密碼），正常回答那個問題就好，但回答完一定要接著問這個表單還缺的必填欄位，不能就此放棄不再問，也不能誤以為表單已經結束。
- 如果客人在其他情境下提供的內容剛好能回答這個進行中表單缺少的必填欄位（例如客人為了核對身份講出房號，而這個房號正好也是表單缺少的欄位），把這個值視為已回答該欄位，不用讓客人重複講一次。`
}

interface ParsedFormSubmit { formId: string; answers: Record<string, string> }

function extractFormSubmit(reply: string): { visibleReply: string; submit: ParsedFormSubmit | null } {
  const m = reply.match(FORM_SUBMIT_RE)
  if (!m) return { visibleReply: reply, submit: null }
  const visibleReply = reply.replace(FORM_SUBMIT_RE, '').trim()
  try {
    const parsed = JSON.parse(m[1]) as ParsedFormSubmit
    if (!parsed.formId || typeof parsed.answers !== 'object') return { visibleReply, submit: null }
    return { visibleReply, submit: parsed }
  } catch {
    return { visibleReply, submit: null }
  }
}

// 命中標記 → 寫入 cs_form_submissions（來源標記為 cs_chat），並依 notifyTarget 立即通知（daily 批次由 cron 處理）
// AI 在生成這則回覆時已經跟客人說「已收到」，這裡如果查到當天已有一模一樣的內容，
// 代表是重複送出（同一份訂單被問完兩次），靜默略過即可，不用再打擾客人；但如果是
// 查無入住紀錄，代表可能不是當天入住的客人，AI 沒能力事先擋下（標記是回覆生成完
// 才解析出來），只能事後主動補一則訊息請客人確認，而不是照樣通知員工出餐。
// 回覆送出前先檢查：表單有房號欄位但當天查無入住 → 回傳原因（併進回覆請客人確認，不存紀錄、不通知員工出餐）。
// 重複送出（當天一模一樣的內容）不算問題，交給 saveFormSubmissionFromChat 靜默略過。
async function formSubmitRoomIssue(userId: string, forms: CsChatForm[], submit: ParsedFormSubmit): Promise<string | null> {
  const form = forms.find(f => f.id === submit.formId)
  if (!form) return null
  try {
    const supabase = getServiceClient()
    const match = await resolveTodaySubmission(supabase, form.id, form.fields, submit.answers)
    if (match.kind === 'duplicate') return null
    const roomCheck = await verifyRoomCheckedInToday(supabase, userId, form.fields, submit.answers)
    return roomCheck.ok ? null : roomCheck.reason
  } catch {
    return null
  }
}

async function saveFormSubmissionFromChat(
  userId: string, platform: string, customerId: string, industry: string,
  forms: CsChatForm[], submit: ParsedFormSubmit,
  fromName?: string, notifyWebhooks: NotifyWebhook[] = [],
): Promise<void> {
  const form = forms.find(f => f.id === submit.formId)
  if (!form) return
  try {
    const supabase = getServiceClient()
    const match = await resolveTodaySubmission(supabase, form.id, form.fields, submit.answers)
    if (match.kind === 'duplicate') return

    // 房號查無當天入住的情況已在回覆前由 formSubmitRoomIssue 擋下並併進回覆，這裡只做保險
    const roomCheck = await verifyRoomCheckedInToday(supabase, userId, form.fields, submit.answers)
    if (!roomCheck.ok) return

    const notifyTarget = form.notify_target
    const isImmediate = notifyTarget?.batchMode === 'immediate'
    const isManual = notifyTarget?.batchMode === 'manual'
    const isUpdate = match.kind === 'update'
    // 同一個房號當天已有紀錄、但這次答案不同 → 客人是在改原本的訂單，直接覆蓋原紀錄，
    // 不要另開一筆讓員工分不清哪筆才是最終版本（見 resolveTodaySubmission 註解）
    const { data: row } = isUpdate
      ? await supabase.from('cs_form_submissions')
          .update({ answers: submit.answers, updated_at: new Date().toISOString(), notified_at: null, notify_error: null })
          .eq('id', match.existingId!)
          .select('id')
          .single()
      : await supabase.from('cs_form_submissions').insert({
          form_id: form.id, user_id: userId, industry,
          answers: submit.answers, source: 'cs_chat', platform, from_id: customerId,
        }).select('id').single()
    // notified_at 只在真的送出成功才標記——之前不管有沒有送成功都直接標記，
    // 通知因為 LINE token 失效送不出去時完全沒有人知道。
    if (isImmediate && row) {
      void notifyFormSubmission(
        userId, notifyTarget, form.name,
        formatFormSubmission(form.name, form.fields, submit.answers, null, isUpdate),
        { fields: form.fields, answers: submit.answers, roomRef: null },
      ).then(result => getServiceClient()
        .from('cs_form_submissions')
        .update(result.ok ? { notified_at: new Date().toISOString() } : { notify_error: result.error ?? '未知錯誤' })
        .eq('id', row.id))
    } else if (isManual && row) {
      // manual 模式：客人填好名單，但不自動發送至外部群組，建立工單讓管家確認款項後手動推播
      const formatted = formatFormSubmission(form.name, form.fields, submit.answers, null, isUpdate)
      try {
        await supabase.from('cs_tickets').insert({
          user_id: userId,
          industry,
          platform,
          from_id: customerId,
          from_name: fromName,
          subject: `【行程預訂待核款】${form.name}（${fromName || customerId}）`,
          description: `客人已提交「${form.name}」報名資料，請確認客人匯款入帳後，至自建表單紀錄確認收款並一鍵推播名單至船公司群組。\n\n【報名資料】\n${formatted}`,
          priority: 'high',
          intent: '行程預訂待核款',
        })
      } catch {}
      if (notifyWebhooks?.length) {
        dispatchTicketNotify(
          notifyWebhooks,
          { platform, customerId, industry, fromName },
          `🔔 客人已填寫「${form.name}」，待核對匯款後一鍵推播報名：\n\n${formatted.slice(0, 500)}`
        )
      }
    }
  } catch { /* 不中斷主流程 */ }
}

// ── Strip leaked reasoning / Markdown the model emits despite instructions ────
function cleanReply(raw: string): string {
  let reply = raw
    .replace(/^THOUGHT[\s\S]*?\n\n(?=\S)/i, '')
    .replace(/^<think>[\s\S]*?<\/think>\s*/i, '')
    .replace(/^\*\*思考\*\*[\s\S]*?\n\n(?=\S)/i, '')
  // Discard leading English reasoning paragraphs, but only when Chinese content
  // exists (so a full English/Korean reply for a foreign customer is preserved).
  // 只丟「完全沒有中日韓文字」的開頭段落：真實案例，AI 照入住流程模板回「* 房號：202 *大門密碼：…」，
  // 舊判斷要求段落以中文字開頭，「*」「[圖片]」開頭的段落全被當成思考過程刪掉，客人只收到停車／早餐連結、拿不到密碼。
  const paragraphs = reply.split(/\n\n+/)
  const HAS_CJK = /[一-鿿㐀-䶿]/
  const idx = paragraphs.findIndex(p => HAS_CJK.test(p))
  if (idx > 0 && paragraphs.slice(0, idx).every(p => /[A-Za-z]{3,}/.test(p))) reply = paragraphs.slice(idx).join('\n\n')
  // 模型偶爾把自我檢查的話寫進回覆開頭（真實案例：「一切符合指令。已收到您的匯款明細截圖！」）
  reply = reply.replace(/^\s*(?:一切)?(?:均|皆)?符合(?:所有)?(?:指令|規則|要求)[。.!！]?\s*/, '')
  return reply.trim()
    .replace(/[^\n]*×\s*1\.\d+\s*=\s*[^\n]*/g, '')   // strip surcharge-multiplier lines
    // 網址後面緊接中文/全形標點卻沒有換行或空白，通訊軟體的超連結偵測會把後面的文字
    // 也吃進同一個超連結，變成打不開的錯誤網址（真實案例：「...parkingread。日後若
    // 需要查詢...」整段被判斷成一個超連結）。不只靠提示詞叫 AI 自己換行——這裡直接
    // 在輸出端偵測「網址後面緊接中文字/全形標點」就強制插入換行，不管 AI 有沒有照做。
    .replace(/(https?:\/\/[^\s　-鿿＀-￯]+)(?=[　-鿿＀-￯])/g, '$1\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\*\*(.+?)\*\*/g, '$1')                  // bold
    .replace(/(?<!\d)\*(?!\d)(.+?)(?<!\d)\*(?!\d)/g, '$1') // italic (skip * next to digits)
    .replace(/^[\*\-] /gm, '')                         // bullets
    .replace(/^#{1,6} /gm, '')                         // headings
    .replace(/---+/g, '')                              // hr
    .trim()
}

// ── 密碼/房號輸出的最後一道防線：不靠指令，靠事實 ──────────────────────────
// 前面加了再多「禁止捏造」的系統提示，本質上都只是「拜託模型別亂講」，模型仍然可能
// 不遵守（真實案例：客人給的訂單碼格式沒觸發任何查詢，模型還是自己編了一組房號密碼）。
// 這裡不再靠「猜有哪些輸入格式該觸發查詢」來補洞，而是直接在輸出端做事實查核：
// 回覆裡如果出現「密碼/房號/門鎖代碼」後面接著一串英數字，但這組值從來沒有出現在系統
// 真正查到的資料（externalDataSection）或這通對話先前已經給過的內容裡，一律視為捏造，
// 攔截换成制式的「請提供識別資訊」，不讓這種回覆真的送到客人手上。
// 上限從 10 拉到 32：門鎖/WiFi 密碼偶爾比 10 碼長（例如知識庫常見的英數混合密碼），
// 上限太短會讓超長的捏造值完全落在偵測範圍外、悄悄放行。
// 用捕獲群組留住標籤（密碼/房號/門鎖代碼），房號的「有憑有據」判斷比密碼更嚴格——見下方。
const SENSITIVE_REVEAL_RE = /((?:房門|房間|大門)?密碼|房號|門鎖代碼)[：:是為]?\s*([A-Za-z0-9#]{3,32})/g
// 真實案例：客人說「已付訂金1000元，想確認餘款」，系統其實從未查詢、也查不到任何訂金／
// 餘額資料（check-in 查詢流程只回房號密碼，不含金流明細），AI 卻直接編了一個「剩餘款項
// 為1200元」給客人——3132-1000 根本不等於1200，純屬憑空捏造。餘款/尾款這類金額跟房號
// 一樣是「這位客人專屬」的事實，永遠不能讓知識庫的內容背書（知識庫不會寫特定客人欠多少
// 錢），只能來自這次真的查到的訂單資料；目前系統本來就沒有訂金/餘額查詢功能，等於這類
// 宣告一律會被攔截，逼 AI 老實說查無明細，而不是自己算一個數字出來。
const BALANCE_REVEAL_RE = /(餘款|尾款|剩餘款項|餘額|差額)[：:是為約]{0,2}\s*(?:NT\$|NTD\$?|\$)?\s*([\d,]{2,10})\s*元?/g
// 真實案例：客人傳 Trip 訂單截圖，訂單號因平台顯示給客人與給業者不同而查無資料，系統
// 已經在查詢結果裡明講「查無資料、嚴禁提供或捏造」，AI 卻整句無視，自己說「已核對到您
// 的訂房紀錄」，還編了一個「權限有限無法查密碼」的藉口，讓客人以為身份已經核對過、只是
// 密碼要等真人才能給——但密碼其實早就在系統裡，客人也從沒被問過姓名是否正確。這種「宣稱
// 已核對身份」的話術不會出現在系統真正查到資料的模板裡（成功一律是「找到訂單」「找到
// 旅客」「找到 N 筆」這類字眼，見 checkin-lookup.ts），下方查詢結果沒有出現任何「找到」
// 字樣時，AI 卻講出「已核對/已找到」這類確認話術，一律視為捏造身份核對結果。
// 真實案例二：AI 講的不是「已核對到」而是「已為您查到」（中間多插了「為您」），原本
// 「已」後面緊接動詞的寫法抓不到這種插入敬語的變體，同一種捏造換個講法就漏放行——改成
// 允許「已」跟動詞之間夾雜「經／為／替／幫／您／你」等常見敬語詞，涵蓋更多實際講法。
const FAKE_CONFIRMATION_RE = /已(?:經)?(?:為|替|幫)?(?:您|你)?(?:核對|查(?:到|詢)|找到)|已(?:經)?(?:為|替|幫)?(?:您|你)?確認(?:了)?(?:您|你)?的?(?:訂單|訂房|預訂)/
const NO_FABRICATION_FALLBACK = '不好意思，目前無法為您查詢到相關資訊，麻煩提供您的訂單編號、訂房大名或訂房手機號碼，我立即為您確認。'
const BALANCE_ESCALATION_FALLBACK = '不好意思，系統目前無法查詢訂金與餘額明細，我已經幫您通知管家人工核對，確認後會盡快回覆您正確的金額，謝謝您的耐心等候。'

// 客人問訂金/餘款時，系統本來就沒有金流查詢功能，不能只丟一句「查無資料」就結束——
// 真實案例顯示這種情況客人會反覆追問，AI 也可能在後續某一輪又忍不住編一個數字。
// 這裡直接建立工單通知管家人工核對，比照 createExhaustedLookupTicket 的「先真的建立
// 工單，才能讓 AI 誠實說已經轉真人」邏輯，避免又是一句沒有兌現的空話。
// 客人說是打電話／現場／跟管家訂的房（人工訂房）：系統常常還沒建檔，價格也是管家個別給的（例如單人入住折抵）。
// 真實案例：客人說「剛剛打電話訂 12/1 一個人」，系統查無這筆訂單，AI 卻回「已確認您的訂單為 12/1 301 海景加大床房」
// （301 那天是別的客人），客人問「費用是 1500 嗎」，AI 又報系統房價 2,500。實際上是管家給的特殊價。
// → 查無訂單時不可說已確認，房型、金額一律以管家告知為準，並建工單請管家確認。
const MANUAL_BOOKING_RE = /電話.{0,6}訂|打(?:過)?電話|現場訂|(?:跟|和|向)(?:管家|老闆|櫃台|你們|您).{0,6}訂/
const PRICE_IN_REPLY_RE = /\d[\d,]{2,}\s*(?:元|塊)|NT\$?\s*\d/
const PRICE_ASK_RE = /費用|價(?:格|錢)?|多少錢|金額|\d{3,}/
const MANUAL_BOOKING_FALLBACK = '您好，電話或現場訂房的房型與金額以管家跟您確認的內容為準（系統可能還在建檔中），我已經請管家為您核對，確認後會盡快回覆您，請稍候 🙏'
async function enforceManualBooking(
  reply: string, externalDataSection: string, history: HistoryMsg[],
  userId: string, platform: string, customerId: string, industry: string, lastMessage: string,
  notifyWebhooks: NotifyWebhook[] = [], preview = false,
): Promise<string> {
  const recentUser = [...history.filter(m => m.role === 'user').slice(-6).map(m => m.content), lastMessage].join('\n')
  if (!MANUAL_BOOKING_RE.test(recentUser)) return reply
  const found = externalDataSection.includes('找到')
  const fakeConfirm = !found && FAKE_CONFIRMATION_RE.test(reply)
  const priceAnswer = PRICE_ASK_RE.test(lastMessage) && !/鯨|登島|繞島|行程|早餐|eSIM/i.test(lastMessage) && PRICE_IN_REPLY_RE.test(reply)
  if (!fakeConfirm && !priceAnswer) return reply
  // 草稿預覽模式：仍回安全文字，但不建工單、不通知
  if (preview) return MANUAL_BOOKING_FALLBACK
  try {
    const { data: existing } = await getServiceClient().from('cs_tickets').select('id')
      .eq('user_id', userId).eq('from_id', customerId).eq('intent', '人工訂房待確認')
      .in('status', ['open', 'in_progress']).limit(1)
    if (!existing?.length) {
      const summary = await summarizeTicketReason('人工訂房待確認', history, lastMessage)
      await getServiceClient().from('cs_tickets').insert({
        user_id: userId, industry, platform, from_id: customerId,
        subject: '電話／現場訂房，請管家確認房型與金額',
        description: `${summary ? `摘要：${summary}\n\n` : ''}客人表示是打電話或現場訂的房，${found ? '' : '系統查無這筆訂單，'}AI 未自行確認房型或報價，請管家跟客人確認並建檔。\n\n最後一則訊息：${lastMessage.slice(0, 300)}`,
        priority: 'high', intent: '人工訂房待確認',
      })
      dispatchTicketNotify(notifyWebhooks, { platform, customerId, industry }, `🔔 客人電話／現場訂房，請確認房型與金額：\n\n${lastMessage.slice(0, 300)}`)
    }
  } catch { /* 不中斷主流程 */ }
  return MANUAL_BOOKING_FALLBACK
}

async function createBalanceCheckTicket(
  userId: string, platform: string, customerId: string, industry: string, lastMessage: string, notifyWebhooks: NotifyWebhook[], history: HistoryMsg[] = [],
): Promise<void> {
  try {
    const { data: existing } = await getServiceClient()
      .from('cs_tickets')
      .select('id')
      .eq('user_id', userId).eq('from_id', customerId)
      .eq('intent', '訂金餘款人工核對')
      .in('status', ['open', 'in_progress'])
      .limit(1)
    if (existing?.length) return  // 已有未結工單，不重複建立
    const summary = await summarizeTicketReason('訂金餘款人工核對', history, lastMessage)
    await getServiceClient().from('cs_tickets').insert({
      user_id: userId, industry, platform, from_id: customerId,
      subject: '客人詢問訂金/餘款，系統無金流查詢功能',
      description: `${summary ? `摘要：${summary}\n\n` : ''}客人詢問訂金或剩餘款項，系統沒有訂金/付款明細查詢功能，AI 已誠實告知查無資料，需要專員人工核對金額。\n\n最後一則訊息：${lastMessage.slice(0, 300)}`,
      priority: 'high', intent: '訂金餘款人工核對',
    })
    dispatchTicketNotify(notifyWebhooks, { platform, customerId, industry }, `🔔 客人詢問訂金/餘款，需人工核對：\n\n${lastMessage.slice(0, 300)}`)
  } catch { /* 不中斷主流程 */ }
}

// 真實案例：凌晨 00:25 客人說「我是 10/29 入住」，AI 回「今天已是入住當天，且已過 14:50 開放時間」。
// 尚未到密碼開放時間時，回覆若宣稱「已過/已到開放時間」一律換成制式說明。
const CHECKIN_PASSED_CLAIM_RE = /已(?:經)?(?:超)?(?:過|到)了?[^。！!？?\n]{0,20}(?:開放|入住時間|取(?:得)?密碼|\d{1,2}[:：]\d{2})/
function enforceCheckinTimeClaim(
  reply: string, ci: { before: boolean; checkinTime: string; stayTime: string; nowHHMM: string } | null,
  targetLanguage = '繁體中文',
): string {
  if (!ci?.before || !CHECKIN_PASSED_CLAIM_RE.test(reply)) return reply
  if (targetLanguage === 'English') {
    return `Hello! Current Taiwan time is ${ci.nowHHMM}. Door codes and room numbers will be available starting at ${ci.checkinTime} on your check-in date (check-in time is ${ci.stayTime}). Please provide your booking number, guest name, or phone number after ${ci.checkinTime}, and I will look it up for you immediately 🙏`
  }
  return `您好！目前台灣時間 ${ci.nowHHMM}，大門／房門密碼與房號於入住當天 ${ci.checkinTime} 起開放查詢（入住時間為 ${ci.stayTime}）。請於入住當天 ${ci.checkinTime} 後提供${ID_ASK_PHRASE}，我會立即為您查詢 🙏`
}

// 請客人提供身份資料時一律列出三種方式：訂房平台的訂單號碼、訂房人姓名、電話號碼。
// 真實案例：客人問「入住流程」，AI 只回「請提供您的訂單號碼或訂房行動電話」，漏了訂房人姓名
// （Booking.com／Agoda 給客人的單號常跟民宿收到的不同，姓名才查得到）。
const ID_ASK_PHRASE = '訂房平台的訂單號碼、訂房人姓名或電話號碼'
const ID_ASK_PAIR_RE = /「?訂(?:單|房)(?:號碼|編號|單號)」?\s*(?:或(?:是)?|、|\/|／)\s*「?(?:訂房)?(?:行動電話|手機(?:號碼)?|電話(?:號碼)?)(?:號碼)?」?/g
function enforceIdAskPhrase(reply: string, isEnglish = false): string {
  if (isEnglish) {
    if (/name/i.test(reply)) return reply
    return reply.replace(/booking\s*(?:number|id|code)\s*(?:or|\/)\s*phone\s*number/gi, 'booking number, guest name, or phone number')
  }
  if (/姓名|大名/.test(reply)) return reply
  return reply.replace(ID_ASK_PAIR_RE, ID_ASK_PHRASE)
}

// eSIM 贈品：AI 在回覆裡放 <<<ESIM_GIFT:贈品id>>>，這裡依 CS 設定的 eSIM 範本券產生一組客人專屬、
// 只能用一次的兌換碼替換進去；產生失敗就改說由管家提供，不讓 AI 自己編代碼。
const ESIM_GIFT_RE = /<<<ESIM_GIFT:([^>]*)>>>/g
const ESIM_GIFT_FAILED = 'eSIM 兌換碼會由管家確認後提供給您'
const GIFT_NIGHTS_BLOCKED = '系統核對訂單後就會提供給您'
const COMPLAINT_GIFT_BLOCKED = '非常抱歉造成您不好的體驗，您的意見我們已經記錄下來並轉給管家，會盡快改善 🙏'
// 見面禮：第一次入住的客人，身份已核對到訂房系統裡一筆有效（進行中或即將入住）的訂單 → 自動附上一組 eSIM 兌換碼。
// 每位客人只送一次（記在 cs_customers.facts.welcomeEsim）；訂房系統查到入住 2 次以上的回訪客人不送（回訪有自己的贈品）。
// 不佔「促成/賠禮工具箱」的一次額度。
async function appendWelcomeEsim(reply: string, userId: string, platform: string, customerId: string, industry: string, couponCode: string, note: string): Promise<string> {
  try {
    const sb = getServiceClient()
    const { data } = await sb.from('cs_customers').select('facts').eq('user_id', userId).eq('platform', platform).eq('from_id', customerId).eq('industry', industry).maybeSingle()
    const facts = (data?.facts ?? null) as Record<string, unknown> | null
    if (facts?.welcomeEsim) return reply
    const stay = await getVerifiedStayNights(sb, userId, facts)
    if (!stay) return reply
    if (await countGuestStays(sb, userId, facts) >= 2) return reply
    const { data: prof } = await sb.from('profiles').select('email').eq('id', userId).maybeSingle()
    const code = await issueCsGiftCode(String(prof?.email ?? ''), couponCode, `見面禮｜${note}`)
    if (!code) return reply
    await saveConfirmedFacts(userId, platform, customerId, industry, { welcomeEsim: { stay: stay.checkIn, code } })
    return `${reply}\n\n🎁 感謝您的訂房！送您一份 eSIM 見面禮：\n${await formatCsGiftMessage(code, couponCode)}`
  } catch {
    return reply
  }
}

async function fillEsimGiftCodes(reply: string, userId: string, gifts: CsGiftItem[], note: string, platform: string, customerId: string, text: string): Promise<string> {
  const ids = [...reply.matchAll(ESIM_GIFT_RE)].map(m => m[1].trim())
  if (!ids.length) return reply
  // 有抱怨次數條件的贈品：系統自己數（先前已分類為客訴的訊息＋這則是否為客訴），不夠就整則換成致歉，不發碼
  for (const id of new Set(ids)) {
    const min = gifts.find(g => g.id === id)?.minComplaints
    if (!min) continue
    const total = await countPriorComplaints(userId, platform, customerId) + ((await classifyGeneralIntent(text)) === '客訴/抱怨' ? 1 : 0)
    if (total < min) return COMPLAINT_GIFT_BLOCKED
  }
  // 有晚數條件的贈品：送出前再用最新的已核對身份到訂房系統查一次，不符合就不發碼
  let stay: VerifiedStay | null | undefined
  const stayOf = async () => {
    if (stay !== undefined) return stay
    try {
      const { data } = await getServiceClient().from('cs_customers').select('facts').eq('user_id', userId).eq('platform', platform).eq('from_id', customerId).limit(1).maybeSingle()
      stay = await getVerifiedStayNights(getServiceClient(), userId, data?.facts as Record<string, unknown> | null)
    } catch { stay = null }
    return stay
  }
  let email = ''
  try {
    const { data } = await getServiceClient().from('profiles').select('email').eq('id', userId).maybeSingle()
    email = String(data?.email ?? '')
  } catch { /* 取不到就走失敗訊息 */ }
  const issued = new Map<string, string | null>()
  const blocked = new Map<string, number>()
  const staysBlocked = new Set<string>()
  let stays: number | undefined
  const staysOf = async () => {
    if (stays !== undefined) return stays
    try {
      const { data } = await getServiceClient().from('cs_customers').select('facts').eq('user_id', userId).eq('platform', platform).eq('from_id', customerId).limit(1).maybeSingle()
      stays = await countGuestStays(getServiceClient(), userId, data?.facts as Record<string, unknown> | null)
    } catch { stays = 0 }
    return stays
  }
  for (const id of new Set(ids)) {
    const gift = gifts.find(g => g.id === id) ?? null
    if (gift?.minNights) {
      const st = await stayOf()
      if (!st || st.nights < gift.minNights) { blocked.set(id, gift.minNights); continue }
    }
    if (gift?.minStays && (await staysOf()) < gift.minStays) { staysBlocked.add(id); continue }
    const code = gift?.esimCouponCode ? await issueCsGiftCode(email, gift.esimCouponCode, note).catch(() => null) : null
    issued.set(id, code && gift?.esimCouponCode ? await formatCsGiftMessage(code, gift.esimCouponCode) : null)
  }
  return reply.replace(ESIM_GIFT_RE, (_m, raw: string) => {
    if (staysBlocked.has(raw.trim())) return `這項是回訪客人的專屬禮物，麻煩提供您的訂單號碼或訂房手機，${GIFT_NIGHTS_BLOCKED}`
    const min = blocked.get(raw.trim())
    if (min) return `這項贈品需要住宿滿 ${min} 晚，麻煩提供您的訂單號碼或訂房手機，${GIFT_NIGHTS_BLOCKED}`
    const code = issued.get(raw.trim())
    return code
      ? code
      : ESIM_GIFT_FAILED
  })
}

async function enforceNoFabricatedReveal(
  reply: string, externalDataSection: string, history: HistoryMsg[], knowledgeBase: string,
  userId: string, platform: string, customerId: string, industry: string, lastMessage: string,
  notifyWebhooks: NotifyWebhook[] = [], preview = false,
): Promise<string> {
  if (FAKE_CONFIRMATION_RE.test(reply) && !externalDataSection.includes('找到')) {
    return NO_FABRICATION_FALLBACK
  }
  // 查詢結果要求「一字不改照抄」的核對問句時，不信任 AI 自己改寫——真實案例：系統查到訂單、
  // 要先問客人來意，AI 卻自己依昨天的對話推算成「明天入住」回給今天入住的客人。
  if (externalDataSection.includes(CHECKIN_INTENT_ASK) && !reply.includes(CHECKIN_INTENT_ASK)) return CHECKIN_INTENT_ASK
  const verifyAsk = externalDataSection.match(/請問訂房登記的姓名是不是「[^」\n]{1,40}」[^\n]*/)
  if (verifyAsk && !NAME_VERIFY_ASK_RE.test(reply)) return verifyAsk[0]
  // 沒有任何查詢結果卻寫出「房門／大門密碼：（文字）」——真實案例：AI 寫「房門密碼：依現場電子鎖設定為主」
  const hasLookupResult = /【(入住資訊查詢結果|訂單查詢結果|外部資料表)/.test(externalDataSection)
  if (!hasLookupResult && /(房門|大門)密碼[：:]\s*[^\sA-Za-z0-9#]/.test(reply)) return NO_FABRICATION_FALLBACK
  const idMatches = [...reply.matchAll(SENSITIVE_REVEAL_RE)]
  const balanceMatches = [...reply.matchAll(BALANCE_REVEAL_RE)]
  if (!idMatches.length && !balanceMatches.length) return reply
  const priorAssistantText = history.filter(m => m.role === 'assistant').map(m => m.content).join('\n')
  // 真實案例：訂單號碼、價格等欄位本來就會出現一長串數字，裡面可能剛好包含客人要的
  // 密碼/房號長度的子字串（例如訂單號「M261221-1977」尾段剛好是 1977）——舊版用
  // String.includes 做子字串比對，AI 把這種「剛好出現在資料裡但其實是別的欄位」的數字
  // 當密碼講出去也會被誤判為「有憑有據」而放行。一律改成要求前後都不是英數字的完整
  // token 比對，不能只是被包在更長數字裡的一段。
  const hasToken = (text: string, v: string) => {
    const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`).test(text)
  }
  const backedByQuery = (v: string) => hasToken(externalDataSection, v) || hasToken(priorAssistantText, v)
  // 真實案例：查無資料的情況下，AI 還是自己編了一個「房號：201」——201 剛好也出現在
  // 知識庫的房型介紹清單裡（房型列表本來就會列出全部房號），舊版邏輯把「知識庫裡有出現
  // 這個字串」當成有憑有據，結果知識庫的房型清單反而變成 AI 捏造房號時的擋箭牌。
  // 房號是「這位客人的房間是幾號」這種客人專屬事實，只能來自這次真的查到的訂單資料，
  // 不能只因為知識庫的房型列表剛好提到同一個數字就當作有根據；密碼/門鎖代碼則維持原本
  // 允許知識庫背書（全館通用的 WiFi 密碼、公共門鎖代碼本來就白紙黑字寫在知識庫裡，不是
  // 客人專屬資料，不需要走查詢流程）。
  // 真實案例：客人下午要房門密碼，這輪沒有查到訂單，AI 把早上給過的大門密碼 102212 當成房門密碼
  // 回給客人（大門密碼出現在先前回覆裡，舊邏輯就當作有根據）。房門密碼只認本輪查詢結果，
  // 或先前回覆中同樣標示為「房門密碼」的同一組數字。
  const hasUnbackedId = idMatches.some(([, label, value]) => {
    if (/^(房門|房間)/.test(label)) {
      const esc = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const sameLabel = new RegExp(`(房門|房間)密碼[：:是為]?\\s*${esc}(?![A-Za-z0-9])`)
      if (sameLabel.test(externalDataSection) || sameLabel.test(priorAssistantText)) return false
      // 這輪根本沒有任何查詢結果（externalDataSection 裡可能只有贈品代碼、行李寄放提示等
      // 跟密碼無關的系統提示），不能拿裡面剛好出現的數字當密碼的根據。
      if (!hasLookupResult) return true
      // 密碼表（Google Sheets 等）欄位名稱不一定叫「房門密碼」：資料裡完全沒有這個標籤時才退回只比對數字，
      // 但仍要求是完整 token，不能只是被包在訂單號碼等更長數字裡的一小段。
      return /房門密碼/.test(externalDataSection) || !hasToken(externalDataSection, value)
    }
    if (backedByQuery(value)) return false
    if (label === '房號') return true
    // 知識庫背書要整段相符：真實案例：知識庫 WiFi 密碼「19770803aa」，AI 截一段「1977」當大門密碼給客人。
    // 大門密碼還要知識庫裡確實寫在「大門」旁邊（固定大門密碼的商家），不能拿 WiFi 等其他密碼頂替。
    const esc = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const token = `${esc}(?![A-Za-z0-9])`
    if (label === '大門密碼') return !new RegExp(`大門[^\\n]{0,12}(?<![A-Za-z0-9])${token}`).test(knowledgeBase)
    return !new RegExp(`(?<![A-Za-z0-9])${token}`).test(knowledgeBase)
  })
  const hasUnbackedBalance = balanceMatches.some(([, , value]) => !backedByQuery(value.replace(/,/g, '')))
  if (hasUnbackedBalance) {
    if (!preview) await createBalanceCheckTicket(userId, platform, customerId, industry, lastMessage, notifyWebhooks, history)
    return BALANCE_ESCALATION_FALLBACK
  }
  return hasUnbackedId ? NO_FABRICATION_FALLBACK : reply
}

// 客人傳訂單/房卡截圖詢問密碼時，圖片內容不能直接被回覆模型當成「已核對」的系統資料採信
// （模型看得懂圖片文字，但那只是客人單方面提供的畫面，不代表系統真的查得到這筆訂單）。
// 用一次便宜的圖片辨識抽出訂單號/姓名候選，交給呼叫端走真正的資料庫查詢；查無資料一樣要老實說查無資料。
async function extractOrderClueFromImage(
  imageBuffer: Buffer,
  imageMimeType: string,
  google: (m: string) => LanguageModel,
): Promise<{ order_number: string | null; guest_name: string | null } | null> {
  for (const m of ['gemini-2.5-flash', 'gemini-3.1-flash-lite']) {
    try {
      const { text } = await generateText({
        model: google(m),
        messages: [{
          role: 'user',
          content: [
            { type: 'text' as const, text: '這張圖片可能是訂房平台的訂單畫面截圖。請找出圖中的「訂單號碼/確認碼」與「入住旅客姓名」，只回傳 JSON：{"order_number": "字串或null", "guest_name": "字串或null"}。看不出來的欄位填 null，不要猜測。只回傳 JSON，不要其他說明。' },
            { type: 'image' as const, image: new Uint8Array(imageBuffer), mimeType: imageMimeType } as any,
          ],
        }],
      })
      const match = text.match(/\{[\s\S]*\}/)
      if (!match) continue
      const parsed = JSON.parse(match[0]) as { order_number?: string | null; guest_name?: string | null }
      return { order_number: parsed.order_number || null, guest_name: parsed.guest_name || null }
    } catch {
      // try next model
    }
  }
  return null
}

// ── AI reply (直接呼叫 Gemini / Claude，不經過 cs-chat 路由) ─────────────────
export async function getAIReply(
  message: string,
  knowledge: CsKnowledge,
  history: HistoryMsg[] = [],
  userId = '',
  sellSection = '',
  gapNote = '',
  imageBuffer?: Buffer,
  imageMimeType?: string,
  platform = '',
  customerId = '',
  discountAlreadyOffered = false,
  customerFacts?: Record<string, any>,
  bookingCommitSection = '',
  onsiteSection = '',
  clientLocale = '',
  preview = false,
): Promise<string> {
  const rawDetectedLang = detectMessageLanguage(message, clientLocale || customerFacts?.clientLanguage)
  // 客人前面都講中文、這則只是很短的內容（身分證字號、車牌、OK…）→ 沿用中文。
  // 真實案例：客人一直講中文，傳身分證字號「L224788183」，AI 判成英文、用英文回覆。
  const recentUserZh = history.filter(m => m.role === 'user').slice(-4).some(m => /[一-龥]/.test(m.content))
  const shortMessage = message.trim().split(/\s+/).filter(Boolean).length <= 3
  const detectedLang = rawDetectedLang !== '繁體中文' && rawDetectedLang !== '简体中文' && recentUserZh && shortMessage
    ? '繁體中文'
    : rawDetectedLang
  const targetLanguage = (knowledge.replyLanguage && knowledge.replyLanguage !== 'auto')
    ? knowledge.replyLanguage
    : detectedLang

  const isChineseTarget = targetLanguage === '繁體中文' || targetLanguage === '简体中文' || targetLanguage === 'zh-TW' || targetLanguage === 'zh-CN'

  const FALLBACK = isChineseTarget
    ? '感謝您的訊息，我們的客服人員將盡快與您聯繫。'
    : (targetLanguage === 'English'
        ? 'Thank you for your message. Our staff will contact you shortly.'
        : (targetLanguage === '日本語'
            ? 'メッセージありがとうございます。担当者が確認次第、ご連絡いたします。'
            : 'Thank you for your message. Our staff will contact you shortly.'))

  try {
    const langInstruction = isChineseTarget
      ? (knowledge.replyLanguage === 'auto'
          // 系統已依客人這則與前幾則訊息判斷出要用中文（例如客人一直講中文，這則只傳英文拼音姓名「Hou chiang yen」或身分證字號），
          // 直接指定語言；原本叫 AI 自己看「這一則訊息的語言」，英文拼音姓名就被回成英文。
          ? `請用 ${targetLanguage} 回覆。系統已判斷客人使用中文：訊息裡的英文拼音姓名、訂單號碼、身分證字號等不代表客人改用英文。`
          : `無論你自己的規則、知識庫是用什麼語言寫的，一律用 ${knowledge.replyLanguage} 回覆客人。`)
      : `【語言強制最高指示——最高優先級，覆蓋所有中文模板與指示】\n目前客人使用的語言為：${targetLanguage}（非中文）。\n你的整個回覆「必須 100% 完全使用 ${targetLanguage}」！\n1. 絕對嚴禁在回覆中輸出任何中文字元（除繁體房型名稱或店名專有名詞外）！\n2. 下方系統資料若包含中文（如「旅客姓名」、「房間」、「房門密碼」、「大門密碼」、「停車資訊」、「早餐資訊」等），你「必須將所有標籤與說明文字翻譯為 ${targetLanguage}」後再輸出（例如翻譯為 Guest Name, Room, Room Door Code, Front Door Code, Parking Information, Breakfast Information...），嚴禁直接照抄繁體中文標籤！\n3. 開場親切表明 AI 身分時，也必須全程使用 ${targetLanguage}（例如 "Hello! I am Xiao Qiao, your AI assistant..."，嚴禁輸出「您好！我是喬民宿的 AI 智慧助理」或「您好！為您查詢到您的入住資訊如下」等中文句）！`

    const baseInstructions = knowledge.systemPrompt?.trim()
      ? knowledge.systemPrompt.trim()
      : (knowledge.bookingFlowEnabled
          ? buildBookingSystemPrompt(knowledge.paymentInfo, knowledge.bookingFlows, knowledge.csBookingMode, knowledge.officialBookingUrl)
          : '你是一個專業的客服 AI 助理，代表公司提供售後支援。語氣親切專業，回答簡潔明瞭，不捏造資訊。')

    // hour12:false 在部分 ICU 版本午夜會印成 24:xx（真實案例：00:16 被寫成 24:16，AI 以為已過 14:50），一律用 h23
    const taiwanTime = new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hourCycle: 'h23' })
    let checkinState: { before: boolean; checkinTime: string; stayTime: string; nowHHMM: string } | null = null
    // 入住時間只認客服系統（source_prefs.checkinTime）或訂房系統（bnb_profiles.check_in_time）的人工設定，
    // 知識庫／提示詞裡寫死的時間不可信（真實案例：知識庫寫 15:00、設定是 14:50，AI 在 14:22 說「已過 15:00」）。
    let checkinTimeLine = ''
    if (knowledge.csBookingMode !== 'none') {
      try {
        const ci = await checkBeforeCheckin(getServiceClient(), userId)
        checkinState = ci
        checkinTimeLine = ci.checkinTime === ci.stayTime
          ? `\n- 【入住時間——唯一依據，優先於知識庫與任何其他文字】入住時間為每日 ${ci.stayTime}，密碼／房號同一時間開放查詢；目前台灣時間 ${ci.nowHHMM}，今日${ci.before ? '尚未到' : '已到'}入住時間${ci.before ? '（只限今天才入住的客人；入住日在今天之前、仍在住宿期間的客人，例如凌晨才抵達，不受此限，以查詢結果為準）' : ''}。知識庫或提示詞中寫的其他入住時間一律以此為準。`
          : `\n- 【入住時間與密碼開放時間——唯一依據，優先於知識庫與任何其他文字】入住時間為每日 ${ci.stayTime}（客人問幾點入住、幾點可以進房，一律回答 ${ci.stayTime}）；大門／房門密碼與房號每日 ${ci.checkinTime} 起開放查詢（判斷能否提供密碼只看這個時間）。目前台灣時間 ${ci.nowHHMM}，今日${ci.before ? '尚未到' : '已到'}密碼開放時間${ci.before ? '（只限今天才入住的客人；入住日在今天之前、仍在住宿期間的客人，例如凌晨才抵達，不受此限，以查詢結果為準）' : ''}。知識庫或提示詞中寫的其他時間一律以此為準。`
      } catch { /* 取不到設定就不加 */ }
    }

    const geminiKey = process.env.GOOGLE_AI_API_KEY
    if (!geminiKey) return FALLBACK

    const google = createGoogleGenerativeAI({ apiKey: geminiKey })

    // Fuzzy identity verifier for sensitive order fields (CN↔EN romanization, surname order)
    const convUserText = [...history.filter(m => m.role === 'user').map(m => m.content), message].join('\n')
    const verifyName = async (storedName: string, conv: string): Promise<boolean> => {
      if (!storedName.trim() || !conv.trim()) return false
      try {
        const { text } = await generateText({
          model: google('gemini-3.1-flash-lite'),
          messages: [{
            role: 'user',
            content: `訂單登記的姓名是：「${storedName}」\n客人在對話中提供的內容：「${conv.slice(-600)}」\n\n請判斷：客人是否說出了與登記姓名屬於「同一個人」的姓名？\n比對規則（皆視為相符）：中文與英文拼音互換、發音相近即可（拼法不需完全一致，如 Chen=Chern、Lee=Li）、姓氏可在前或在後、大小寫與空格差異。\n只有當你有把握是同一人時回 YES；客人未提供姓名或無法確認時回 NO。只回一個詞：YES 或 NO。`,
          }],
        })
        return /^\s*yes/i.test(text)
      } catch { return false }
    }

    // 資料來源偏好（價格／密碼各自切換訂單系統或客服自建資料）
    let priceFromCalculator = false
    let passwordFromDatasource = false
    if (userId) {
      const { data: prefSrc } = await getServiceClient()
        .from('cs_data_sources').select('config')
        .eq('user_id', userId).eq('type', 'source_prefs').maybeSingle()
      const pc = prefSrc?.config as { priceSource?: string; passwordSource?: string } | null
      priceFromCalculator = pc?.priceSource === 'pricing_calculator'
      passwordFromDatasource = pc?.passwordSource === 'datasource'
    }

    let externalDataSection = userId
      ? await queryDataSources(userId, message, knowledge.bookingFlowEnabled, { conversationText: convUserText, verifyName }, !!(imageBuffer && imageMimeType))
      : ''

    // 預約系統串接：客人問預約／時段或提供手機號碼時，附上服務、空檔、預約連結與該客人的預約紀錄
    if (userId) externalDataSection += await reserveContextForCs(userId, message).catch(() => '')

    externalDataSection += luggageHint(message)

    // 真實案例：管家人工提示客人「輸入『帳號』二字取得付款資訊」（民宿慣用的付款觸發詞，
    // 知識庫的賞鯨付款說明也是這樣寫），但客人真的只回一個「帳號」時，這則訊息完全沒有
    // 上下文可依循（跟管家提示之間常常隔了好幾小時，系統會判斷成新的一輪對話），AI 只能
    // 自己猜「帳號」是在問什麼，結果猜成 WiFi 帳號。這裡直接把它當成固定觸發詞處理，
    // 不讓 AI 用猜的。
    // 這支路由是全平台商家共用的同一份程式碼，不是只服務單一商家——「帳號＝匯款帳號」
    // 只是民宿業「線上訂房/訂行程一律用匯款」這種場景的慣例，換成其他產業（例如會員制、
    // 教育類），客人講「帳號」很可能是在問登入帳號，此時套用這條規則反而會答錯，所以
    // 額外限制只在 homestay 產業才啟用，避免這條規則影響到其他產業的商家。
    const PAYMENT_ACCOUNT_KEYWORD_RE = /^(匯款)?帳(號|戶)$/
    if (knowledge.industry === 'homestay' && PAYMENT_ACCOUNT_KEYWORD_RE.test(message.trim()) && knowledge.paymentInfo) {
      externalDataSection = `\n\n【系統提示——客人輸入的「帳號」是本民宿詢問付款/匯款帳號的固定觸發詞，不是在問 WiFi 帳號或其他帳號，請直接提供以下匯款資訊】\n${knowledge.paymentInfo}${externalDataSection}`
    }

    // 偵測訂單號 → 提供入住密碼（兩種來源都受入住時間限制）
    let orderLookupDone = false
    let currentLookupKind: LookupKind | null = null
    let currentLookupFailed = false
    if (userId) {
      // 客人這則或最近幾則訊息提到的訂房平台（沒提到就是 null，不強制先問平台）——
      // 用來決定訂單號查無資料時要改問什麼，以及姓名比對優先比哪個平台的訂單
      const recentUserText = history.filter(m => m.role === 'user').slice(-8).map(m => m.content).join('\n')
      const platformHint = detectBookingPlatform(message) ?? detectBookingPlatform(recentUserText)
      // 上一輪如果是「請問訂房登記的姓名是不是「XXX」呢？」的身份核對問句，且客人這則訊息
      // 是明確的肯定回覆（且沒有夾帶新的訂單號碼/電話，那種情況讓下面照舊走新的查詢），
      // 才用這個已經核對過的姓名重查、直接給密碼——沒有核對過的模糊比對絕對不能直接洩漏。
      // 真實案例：客人回「對對！」，固定 regex 只認得單獨「對」字或「是的／沒錯」等固定
      // 詞語，判斷失敗後系統再也不會用核對過的姓名重查，客人被卡在一直被要求提供手機
      // 號碼（但那組手機號碼本來就查不到）的死循環裡，永遠拿不到密碼——改用 LLM 判斷
      // 客人是否為肯定回覆，涵蓋各種口語說法。
      const lastAssistantMsg = [...history].reverse().find(m => m.role === 'assistant')?.content ?? ''
      const verifyMatch = lastAssistantMsg.match(NAME_VERIFY_ASK_RE)
      let handledByConfirm = false
      // 客人來意：上一輪 AI 已在要求身份資料，或客人最近幾則訊息有提到入住／密碼，就算已知
      // 是來取密碼的——比對成功可以直接給；來意不明（一開口就丟姓名或單號）時，查到資料
      // 也要先跟客人確認（姓名＋入住日期，或是否要查入住密碼），客人肯定後才給。
      const CHECKIN_INTENT_RE = /入住|密碼|房號|開門|check\s*in|鑰匙|門鎖|進房|到(了|門口|現場|樓下)|樓下|抵達|(要|來|過去)住|password/i
      const recentUserMsgs = [...history.filter(m => m.role === 'user').slice(-3).map(m => m.content), message]
      const intentKnown = /大名|姓名|訂單編號|訂單號碼|電話號碼|手機號碼/.test(lastAssistantMsg)
        || recentUserMsgs.some(t => CHECKIN_INTENT_RE.test(t))
      const withIntent = (r: string) => (intentKnown ? r : wrapUnknownIntentResult(r))
      const intentConfirmed = lastAssistantMsg.includes(CHECKIN_INTENT_ASK)
        && (await isAffirmativeReply(message.trim(), google('gemini-3.1-flash-lite'))) === 'yes'
      if (verifyMatch && !NUMERIC_ORDER_RE.test(message) && !ALPHANUMERIC_ORDER_RE.test(message) && !PHONE_RE.test(message)
        && (await isAffirmativeReply(message.trim(), google('gemini-3.1-flash-lite'))) === 'yes') {
        handledByConfirm = true
        orderLookupDone = true
        currentLookupKind = 'name'
        try {
          const confirmedName = verifyMatch[1]
          const byName = await queryBookingByGuestName(getServiceClient(), userId, confirmedName, google('gemini-3.1-flash-lite'), confirmedName, platformHint)
          if (byName) {
            currentLookupFailed = byName.includes('查無')
            if (!currentLookupFailed && !preview) await saveConfirmedFacts(userId, platform, customerId, knowledge.industry, { confirmedName })
            externalDataSection = `\n\n${byName}${externalDataSection}`
          }
        } catch { /* 不中斷主流程 */ }
      }

      const orderNum = handledByConfirm ? null : (message.match(NUMERIC_ORDER_RE)?.[0] ?? null)
      if (handledByConfirm) {
        // 已經用核對過的姓名處理完這一輪，不再往下走一般的訂單號/電話/姓名判斷鏈。
      } else if (orderNum) {
        orderLookupDone = true
        currentLookupKind = 'order'
        try {
          if (!passwordFromDatasource) {
            // 訂單系統路徑：查 bnb_daily_records/bookings（lib 內已做入住時間 gating）。
            // 無論查無資料的原因是什麼（沒開訂房整合方案／訂單真的不存在），一律要明講
            // 「查無資料、禁止捏造」，絕對不能讓 AI 在沒有任何資料時自己編一組密碼給客人。
            const bnbResult = await queryBnbCheckin(getServiceClient(), userId, orderNum)
            currentLookupFailed = !bnbResult || bnbResult.includes('查無')
            if (!currentLookupFailed && !preview) void saveConfirmedFacts(userId, platform, customerId, knowledge.industry, { orderNumber: orderNum })
            const bnb = bnbResult ? withIntent(bnbResult) : `【入住資訊查詢結果】\n查無訂單「${orderNum}」的資料。\n${noDataFoundSuffix(orderLookupAltMethods(platformHint))}`
            externalDataSection = `\n\n${bnb}${externalDataSection}`
          } else {
            // 資料來源密碼表路徑：未到入住時間加最高優先禁止指令
            const { before, checkinTime, stayTime, nowHHMM } = await checkBeforeCheckin(getServiceClient(), userId)
            if (before) externalDataSection = `\n\n【系統強制指令——最高優先】目前台灣時間 ${nowHHMM} 尚未到密碼開放時間（${checkinTime}）。即使下方資料含密碼或房號，也一律禁止提供；只能告知客人密碼與房號於今日 ${checkinTime} 後開放查詢（入住時間為 ${stayTime}），請於 ${checkinTime} 後再查詢。${externalDataSection}`
          }
        } catch { /* 不中斷主流程 */ }
      } else if (PHONE_RE.test(message) && !passwordFromDatasource) {
        // 沒有訂單號碼，但訊息中有手機號碼——視為與訂單號碼同等強度的身份憑證，直接查。
        // 必須排在 ALPHANUMERIC_ORDER_RE 之前判斷：真實案例，客人傳「Chuang Wei Tso
        // \n0929768181」（姓名換行接手機號碼），ALPHANUMERIC_ORDER_RE 會把姓氏字尾
        // 「Tso」+換行+手機號碼誤判成一組英數字訂單碼（例如「Tso\n0929768181」），
        // 導致查的是一個查無此號的假訂單碼，手機號碼本身反而完全沒被拿去查，AI 在
        // 「查無資料」的情況下還是編了房號跟一句「請使用訂房時設定之密碼」的假密碼
        // 說法給客人。手機號碼是更明確、不會誤判的憑證，優先判斷可以避免這種誤觸發。
        orderLookupDone = true
        currentLookupKind = 'phone'
        try {
          const phone = message.match(PHONE_RE)?.[0] ?? ''
          const byPhone = await queryBookingByPhone(getServiceClient(), userId, phone)
          if (byPhone) {
            currentLookupFailed = byPhone.includes('查無')
            if (!currentLookupFailed && !preview) void saveConfirmedFacts(userId, platform, customerId, knowledge.industry, { phone })
            externalDataSection = `\n\n${withIntent(byPhone)}${externalDataSection}`
          }
        } catch { /* 不中斷主流程 */ }
      } else if (ALPHANUMERIC_ORDER_RE.test(message)) {
        // 訂房平台顯示給客人的訂單碼常有英文字母前綴（如易遊網「ORD0031572074」），
        // 系統存的是平台同步給民宿的另一組純數字碼，兩者對不上——但這仍然是客人在
        // 嘗試提供訂單碼，不能放著不查，否則 AI 會在完全沒有系統資料的情況下自己編一組
        // 房號密碼給客人（真實案例）。查一次，查無資料也要老實說查無資料。
        orderLookupDone = true
        currentLookupKind = 'order'
        try {
          const altOrderNum = message.match(ALPHANUMERIC_ORDER_RE)?.[0] ?? ''
          if (!passwordFromDatasource) {
            const bnbResult = await queryBnbCheckin(getServiceClient(), userId, altOrderNum)
            currentLookupFailed = !bnbResult || bnbResult.includes('查無')
            if (!currentLookupFailed && !preview) void saveConfirmedFacts(userId, platform, customerId, knowledge.industry, { orderNumber: altOrderNum })
            const bnb = bnbResult ? withIntent(bnbResult) : `【入住資訊查詢結果】\n查無訂單「${altOrderNum}」的資料，系統中沒有這筆訂單（有些訂房平台顯示給客人的訂單號跟系統收到的不同）。\n${noDataFoundSuffix(orderLookupAltMethods(platformHint))}`
            externalDataSection = `\n\n${bnb}${externalDataSection}`
          } else {
            const { before, checkinTime, stayTime, nowHHMM } = await checkBeforeCheckin(getServiceClient(), userId)
            if (before) externalDataSection = `\n\n【系統強制指令——最高優先】目前台灣時間 ${nowHHMM} 尚未到密碼開放時間（${checkinTime}）。即使下方資料含密碼或房號，也一律禁止提供；只能告知客人密碼與房號於今日 ${checkinTime} 後開放查詢（入住時間為 ${stayTime}），請於 ${checkinTime} 後再查詢。${externalDataSection}`
          }
        } catch { /* 不中斷主流程 */ }
      } else {
        // 沒有訂單號碼/手機號碼，但這則訊息看起來只是「一個姓名」——只有在「上一輪 AI 自己
        // 剛問過客人的訂房大名/姓名」時才觸發查詢，不能只因為最近幾則對話有出現「入住」等
        // 廣義關鍵字就觸發。真實案例：AI 只問了「請問您是今天入住嗎？」（沒有問姓名），客人
        // 回「我在門口」——這不是姓名，也不是在回答姓名，卻被當成姓名去查訂單、比對到不相干
        // 的客人資料。用「上一輪 AI 是否真的問了姓名」這個更精準的條件避免這種誤觸發。
        const lastAssistantTurn = [...history].reverse().find(m => m.role === 'assistant')?.content ?? ''
        // 真實案例：AI 問「請提供您的訂單編號或訂房時登記的行動電話號碼」（沒有出現「姓名」
        // 兩個字），客人回「00009呂聰明」（訂房編號＋姓名連在一起打），原本只認「大名/姓名」
        // 字樣導致這輪完全不觸發，也擋不到下面的數字前綴姓名判斷——擴大成只要上一輪是在要求
        // 任何一種身份識別資訊就算。
        const askedForName = /大名|姓名|訂單編號|訂單號碼|電話號碼|手機號碼/.test(lastAssistantTurn)
        // 客人把平台跟姓名打在一起（「trip訂的 王小明」）時，拿掉平台字樣再判斷姓名
        const messagePlatform = detectBookingPlatform(message)
        const trimmed = messagePlatform ? stripPlatformMention(message) : message.trim()
        // 客人有時會把訂房編號跟姓名連在一起打（例如「00009呂聰明」），純數字開頭讓
        // NAME_ONLY_RE 直接判定不是姓名，導致這則訊息完全沒有觸發任何查詢——AI 在沒有
        // 比對到任何資料的情況下，還是自己說「已查到」您的訂房紀錄，這種假造比誠實回覆
        // 查無資料更嚴重。這裡額外允許「開頭一段數字＋姓名」的格式，把姓名部分抽出來查。
        const digitPrefixMatch = trimmed.match(/^\d{1,10}[\s,、-]*([A-Za-z一-鿿][A-Za-z一-鿿\s.'-]{1,39})$/)
        const nameCandidate = NAME_ONLY_RE.test(trimmed) ? trimmed : (digitPrefixMatch?.[1] ?? null)
        if (messagePlatform && !trimmed && !passwordFromDatasource) {
          // 客人只回了平台名稱（通常是回答「是透過哪個平台訂房」）——不查詢，依平台引導下一步
          externalDataSection = `\n\n${platformReplyGuidance(messagePlatform)}${externalDataSection}`
        } else if (nameCandidate && !NON_NAME_ACK_RE.test(nameCandidate) && (askedForName || nameCandidate === trimmed) && !passwordFromDatasource) {
          // 客人沒被問就直接傳一個姓名（整則訊息只有姓名）也要查。真實案例：入住當晚客人一開口就傳「侯江諺」「Hou chiang yen」，
          // 訂單登記為 HOU/CHIANGYEN（302），AI 卻只回「請問需要什麼協助」，管家只好人工給密碼。
          // 是否真的是在報姓名仍由下方 looksLikeGuestName 判斷（「我在門口」這類句子不會觸發）。
          // NAME_ONLY_RE 只能抓「形式像姓名（無數字無符號）」，抓不到語意——像「我在門口」
          // 這種完整句子一樣會通過形式檢查，所以再用 LLM 判斷這句話語意上是不是真的在報姓名，
          // 不是的話（例如在描述位置、回答是非題）就不觸發查詢，避免拿無關的話去比對訂單。
          if (await looksLikeGuestName(nameCandidate, google('gemini-3.1-flash-lite'))) {
            orderLookupDone = true
            currentLookupKind = 'name'
            try {
              const byName = await queryBookingByGuestName(getServiceClient(), userId, nameCandidate, google('gemini-3.1-flash-lite'), undefined, platformHint, !intentKnown)
              if (byName) {
                currentLookupFailed = byName.includes('查無')
                if (!currentLookupFailed && !preview) await saveConfirmedFacts(userId, platform, customerId, knowledge.industry, { confirmedName: nameCandidate })
                externalDataSection = `\n\n${byName}${externalDataSection}`
              }
            } catch { /* 不中斷主流程 */ }
          }
        }
      }

      // 客人之前已提供過訂單號碼或手機（儲存於 customerFacts），若本輪對話提出入住或詢問密碼需求（例如「我到了」「我要辦理入住」「請問密碼」），
      // 自動引用已知身分查詢入住資訊；若已到入住日 15:00 後自動給密碼，若未到入住日/時間則自動提醒，免去客人重複打同一組號碼的困擾。
      if (!orderLookupDone && !passwordFromDatasource && customerFacts) {
        const hasCheckinIntent = intentConfirmed || /入住|密碼|房號|開門|check\s*in|鑰匙|門鎖|進房|辦理入住|到(了|門口|現場|樓下)|樓下|抵達|(要|來|過去)住|行李|寄放|提早|提前到|先進去|休息/i.test(message)
        if (hasCheckinIntent) {
          // 依序用記住的訂單號碼、手機、核對過的姓名重查，前一種查無就換下一種。
          // 真實案例：客人早上用姓名核對身分拿到大門密碼，記住的手機查不到訂單，下午要房門密碼時
          // 系統只試了手機就放棄，AI 沒有資料，把大門密碼當房門密碼回給客人。
          const tries: Array<{ kind: LookupKind; run: () => Promise<string | null> }> = []
          if (customerFacts.orderNumber) tries.push({ kind: 'order', run: () => queryBnbCheckin(getServiceClient(), userId, String(customerFacts.orderNumber)) })
          if (customerFacts.phone) tries.push({ kind: 'phone', run: () => queryBookingByPhone(getServiceClient(), userId, String(customerFacts.phone)) })
          if (customerFacts.confirmedName) {
            const savedName = String(customerFacts.confirmedName)
            tries.push({ kind: 'name', run: () => queryBookingByGuestName(getServiceClient(), userId, savedName, google('gemini-3.1-flash-lite'), savedName, platformHint) })
          }
          for (const t of tries) {
            try {
              const result = await t.run()
              if (result && !result.includes('查無')) {
                orderLookupDone = true
                currentLookupKind = t.kind
                currentLookupFailed = false
                externalDataSection = `\n\n${result}${externalDataSection}`
                break
              }
            } catch { /* 換下一種 */ }
          }
        }
      }

      // 客人傳照片（例如訂單/房卡截圖）而不是打字報訂單號時，圖片裡的文字不能直接被
      // 回覆模型當成「已核對」的系統資料採信——先用便宜的圖片辨識抽出訂單號/姓名候選，
      // 一樣走真正的資料庫查詢，查無資料要老實說查無資料。
      if (!orderLookupDone && imageBuffer && imageMimeType) {
        try {
          const clue = await extractOrderClueFromImage(imageBuffer, imageMimeType, google)
          if (clue?.order_number) {
            currentLookupKind = 'order'
            const bnbResult = await queryBnbCheckin(getServiceClient(), userId, clue.order_number)
            // 圖片辨識出的訂單號終究是 AI 視覺模型的猜測，不是客人自己打的——即使剛好比對到
            // 系統裡一筆真實存在的訂單，也可能是別人的訂單截圖，查到資料一律先跟客人核對
            // 身份（見 wrapImageDerivedResultForConfirm），不能直接把密碼給出去。
            if (bnbResult) {
              currentLookupFailed = false
              externalDataSection = `\n\n${wrapImageDerivedResultForConfirm(bnbResult)}${externalDataSection}`
            } else if (clue.guest_name) {
              // 訂單號查無資料時不能就此放棄——真實案例：Trip 這類平台顯示給客人的訂單號
              // 跟同步給業者的訂單號本來就不同，會系統性地查無資料，但圖片裡通常同時印著
              // 旅客姓名，改用姓名再查一次才查得到，而不是讓 AI 在「查無資料」的提示下自己
              // 編一個「已核對到您的訂房紀錄」的話術搪塞客人。
              currentLookupKind = 'name'
              const byName = await queryBookingByGuestName(getServiceClient(), userId, clue.guest_name, google('gemini-3.1-flash-lite'), undefined, platformHint)
              if (byName) {
                currentLookupFailed = byName.includes('查無')
                externalDataSection = `\n\n${wrapImageDerivedResultForConfirm(byName)}${externalDataSection}`
              } else {
                currentLookupFailed = true
                externalDataSection = `\n\n【入住資訊查詢結果】\n查無訂單「${clue.order_number}」的資料。\n${noDataFoundSuffix(orderLookupAltMethods(platformHint))}${externalDataSection}`
              }
            } else {
              currentLookupFailed = true
              externalDataSection = `\n\n【入住資訊查詢結果】\n查無訂單「${clue.order_number}」的資料。\n${noDataFoundSuffix(orderLookupAltMethods(platformHint))}${externalDataSection}`
            }
          } else if (clue?.guest_name) {
            currentLookupKind = 'name'
            const byName = await queryBookingByGuestName(getServiceClient(), userId, clue.guest_name, google('gemini-3.1-flash-lite'), undefined, platformHint)
            if (byName) {
              currentLookupFailed = byName.includes('查無')
              // 圖片辨識出的姓名同樣不是客人自己打的，即使剛好比對到系統裡的訂單，
              // 也要先跟客人核對身份，不能直接洩漏密碼。
              externalDataSection = `\n\n${wrapImageDerivedResultForConfirm(byName)}${externalDataSection}`
            }
          }
        } catch { /* 不中斷主流程 */ }
      }

      // 訂單號碼／手機號碼／訂房姓名任兩種方式都查無資料 → 這是真的需要人工協助，
      // 真的建立工單通知專員，不再只是叫客人換方式查詢卻永遠沒有真人介入（見上方
      // LookupKind 註解：不再要求湊滿三種，兩種不同方式都失敗就足以判定）。
      if (currentLookupKind && currentLookupFailed) {
        const failedKinds = priorFailedLookupKinds(history)
        failedKinds.add(currentLookupKind)
        if (failedKinds.size >= 2 && !preview) {
          await createExhaustedLookupTicket(userId, platform, customerId, knowledge.industry, message, knowledge.notifyWebhooks, history)
          externalDataSection += `\n\n【系統提示——最高優先，覆蓋上方「引導客人換方式查詢」的指示】客人已經嘗試過不同的識別方式（訂單號碼／手機號碼／訂房姓名），系統查詢都查無資料，這次系統已經真的建立工單通知專員。現在可以且應該告訴客人「已經為您建立工單，專員會盡快協助核對資料並與您聯繫」，不用再要求客人換方式查詢，也不要再重複索取客人剛才已經提供過的同一組資訊。`
        }
      }
    }

    // 客人剛確認、訂單已寫入（或寫入失敗）時，以寫單結果為準，不再重出確認清單
    const bookingCompletion = bookingCommitSection
      || (knowledge.bookingFlowEnabled
        ? detectBookingCompletion(knowledge.bookingFlows, history, message, knowledge.paymentInfo, knowledge.csBookingMode)
        : '')
    const tourCompletion = detectTourBookingCompletion(history, message, knowledge.paymentInfo, customerFacts)

    // 商家在工作台填寫的客服專用聯絡電話，優先於知識庫裡任何舊的/過期的電話號碼
    // （知識庫文字檔常是商家自己上傳、事後忘了更新，號碼換了也不會同步）。
    const contactPhoneSection = (knowledge.contactPhone1 || knowledge.contactPhone2)
      ? `\n\n【客服專用聯絡電話——客人要真人客服電話/聯絡方式時，只能提供以下號碼，優先於知識庫或對話紀錄裡出現的任何電話號碼】\n${[knowledge.contactPhone1, knowledge.contactPhone2].filter(Boolean).join('\n')}`
      : ''

    // Authoritative server-side quote. Prefer booking module (Plan A) so bot quotes
    // match online booking; fall back to json_pricing config when no property matches.
    let deterministicQuote = ''
    if (knowledge.bookingFlowEnabled && userId) {
      const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' })
      // 價格來源偏好：pricing_calculator 時跳過訂單系統算價，改用定價計算機
      const bq = priceFromCalculator
        ? null
        : await buildBookingModuleQuote(getServiceClient(), userId, google('gemini-3.1-flash-lite'), convUserText, todayIso)
      if (bq) {
        deterministicQuote = bq
      } else if (knowledge.pricingConfigs.length) {
        const lc = convUserText.toLowerCase()
        const cfg = knowledge.pricingConfigs.find(c => (c.triggerKeywords ?? []).some(kw => kw && lc.includes(kw.toLowerCase())))
          ?? knowledge.pricingConfigs[0]
        deterministicQuote = await buildDeterministicQuote(google('gemini-3.1-flash-lite'), cfg, convUserText, todayIso)
      }
    }

    const salesContext = userId
      ? await buildSalesContext(userId, knowledge.discountMaxPct, knowledge.discountGifts, discountAlreadyOffered, knowledge.campaignOffers, knowledge.campaignOfferSource, knowledge.discountGifts.some(g => g.minNights) ? await getVerifiedStayNights(getServiceClient(), userId, customerFacts).catch(() => null) : null, knowledge.discountGifts.some(g => g.minComplaints) && customerId ? await countPriorComplaints(userId, platform, customerId) : null, knowledge.discountGifts.some(g => g.minStays) ? await countGuestStays(getServiceClient(), userId, customerFacts).catch(() => 0) : null)
      : ''
    const langEnforcement = !isChineseTarget
      ? `\n\n【語言強制提醒——再次強調】客人使用的是 ${targetLanguage}，回覆請務必全程使用 ${targetLanguage}，包含入住資訊、房門密碼與大門密碼標籤、停車與早餐資訊，一律翻譯為 ${targetLanguage}，嚴禁夾帶任何中文。`
      : ''

    // OTA 後台（Booking/Agoda/Trip）對話：平台規定禁止把客人導到站外，回覆一律在平台對話框內完成。
    // 覆蓋知識庫／系統提示中任何「加入官方 LINE／官方帳號／外部連結」的導流指示。
    const isOta = platform === 'booking_com' || platform === 'agoda' || platform === 'trip_com'
    const otaChannelRule = isOta
      ? `\n\n【OTA 平台對話規定——最高優先，覆蓋上方所有導流指示】你現在是在訂房平台（Booking／Agoda／Trip）的官方對話框內回覆客人。平台規定禁止把客人導向站外：\n1. 絕對禁止叫客人「加入官方 LINE／官方帳號」、留下 LINE／電話／Email 或任何外部聯絡方式或連結。\n2. 禁止在句末附加「完整即時訊息請加入官方LINE」之類的導流字句。\n3. 有任何需求直接在此對話框回覆完成即可；需人工處理就說明會請專人處理。`
      : ''

    const systemPrompt = `${baseInstructions}

【重要格式規定】
- 【死命令，最高優先，任何情況都不可違反】絕對禁止自己編造、想像、推測任何資訊——不管是房價、空房狀態、密碼、房號、訂單狀態、政策規則、日期時間、人名、操作步驟，或任何其他資訊，只要不是下方系統資料、知識庫、或這則系統提示裡明確提供的內容，一律不可以自己說出來當作事實講給客人聽；系統沒有查到、知識庫沒有寫、你自己不確定，就要誠實跟客人說「目前查不到／不確定，請稍候或提供其他資訊」，絕對不能為了讓對話聽起來順、為了不讓客人等待或失望，就自己編一個聽起來合理但沒有根據的答案——這條規則優先於你自己的推理、常識判斷，以及本提示裡除了「安全規定」之外的所有其他指示
- 【最優先】${langInstruction}
- 【AI 身分透明與自然呈現規則——務必讓客人清楚知道是由 AI 助理為其服務】
  1. 【開場或首則互動必須表明身分】：
     - 當對話開始、或為新的一輪對話（如客人打招呼「您好」「哈囉」或提出新問題），且前則對話未曾表明身分時，第一句必須自然且親切表明自己是 AI 客服助理（例如：「您好！我是喬民宿的 AI 智慧助理 小喬🌸，很高興為您服務！」）。
  2. 【不必每則回覆都重複囉嗦署名】：
     - 在同一輪接續對話中（例如客人接連詢問車牌、匯款帳號、房型），直接俐落回答問題即可，不需要在每句話最後硬塞「我是 AI」，避免造成客人閱讀負擔。
  3. 【遇權限限制、轉真人或夜間服務時主動表明身分】：
     - 當客人詢問退款、查無訂單、需要專員處理或深夜時段時，必須誠懇表明身分（例如：「我是 AI 助理小喬，此項需為您轉交真人管家人工核對確認...」），讓客人明確知曉當前是由 AI 處理還是已轉交真人！
- 【出海行程與住宿預訂付款規則——最高原則，絕對嚴禁違背】
  1. 【搭船類／出海行程（龜山島、二合一、三合一、401高地、賞鯨、登島、牛奶湖等）】：
     - 付款方式：【一律 100% 全額預付，不收訂金】！（因船公司劃位班次與海難保險必須在出發前全額結清）
     - 【絕對嚴禁向客人提及可以付 30% 訂金】！若客人問「要付全額嗎？」「可以付訂金嗎？」「訂金多少？」，必須明確回答：「搭船/出海/401高地等船班行程因船公司劃位與保險規範，需要全額預付（全額付款）喔！」。
  2. 【純住宿／訂房】：
     - 付款方式：可選擇【付 30% 訂金】或【全額付款】。
  3. 【行程預訂資料收集齊全時，立即主動提供帳號要求付款】：
     - 當預訂行程所需的方案、日期、班次、人數、參加者投保名單（姓名/身分證/生日）與電話齊全時，【必須立即且主動】整理明細、計算總金額，並主動提供客服設定之匯款帳號${knowledge.paymentInfo ? `（${knowledge.paymentInfo.trim()}）` : ''}要求客人全額匯款並提供末五碼對帳！
     - 此時【絕對禁止】轉去詢問停車位、早餐、路線或其他無關問題，第一要務是引導客人完成付款！
  4. 【客人回報已付款／提供後五碼／傳送匯款截圖時】：
     - 當客人說「已匯款」、「已轉帳」、回報末五碼或傳送匯款水單截圖時：
       - 若參加者名單與資料已登記（見下方已登記名單），請親切致謝，告知「已收到您的匯款資訊/截圖，會請管家盡快進行人工對帳確認！您的行程名額已為您保留登記！」，【絕對禁止】再跟客人要一次身分證、生日或姓名！
       - 只有在名單完全沒有提供過時，才提醒補齊參加者投保資料。
  5. 【已登記名單絕對禁止二次索取】：
     - 凡是下方「已登記的行程參加者與投保名單」或對話記錄中已出現過的身分證、生日、姓名、電話，【絕對嚴禁重複向客人索取】！客人已提供過就代表已留存，嚴禁說「請提供身分證/生日」！
- 【對話極度精簡、直球回答、禁止囉嗦廢話與嚴禁句尾慣性追問——最高禁令】
  1. 【直截了當，答完即止】：
     - 回覆一律精簡扼要，直中要害，禁止堆砌客套話、自說自話或長篇大論！
     - 回答完客人的問題即立刻結束，【絕對禁止】在句尾習慣性加上「請問您想了解哪間呢？」、「請問這樣清楚嗎？」、「您想先確認哪一項呢？」、「請問還有其他想詢問的嗎？」等任何多餘追問或引導問句！
  2. 【陳述、確認或致謝，禁止反問】：
     - 當客人只是陳述事實、告知資訊（如「了解」、「好的」、「已匯款」、「我考慮一下」）或禮貌道謝（如「謝謝」、「晚安」），只需簡短禮貌回應（例如「好的，沒問題！」、「收到，祝您旅途愉快！」），【絕對嚴禁】強行拋出新問題反問客人！
  3. 【嚴禁重複詢問已知資訊與嚴禁強推無關行程——特別是賞鯨／龜山島】：
     - 凡是在對話紀錄中、系統 Facts 中、或先前已出現過的資訊（包含：行程參加者名單、身分證字號、姓名、生日、電話、預訂日期、房型、人數、車牌、停車或早餐需求等），【絕對嚴禁再次向客人詢問或索取】！客人已明確表示不需要的事項，也絕對嚴禁二次提及！
     - 【嚴禁每次回覆都強推賞鯨／出海行程】：
       - 只有當客人「主動主動詢問」賞鯨、登島、龜山島等行程，或客人「正在預訂出海行程」時，才能討論行程！
       - 若客人是在處理【訂房、國旅卡、付款連結、匯款、停車、入住時間、自付額、退款】等純住宿事務，【絕對嚴禁】在每次回答句尾硬塞或主動提及「是否需要賞鯨行程」、「烏石港搭船提醒」、「船班行程費用需全額預付」！客人沒有問行程就絕口不提行程，嚴禁像牛皮癬一樣每次回覆都反覆追問客人要不要賞鯨！
  4. 【處理付款/帳務時禁止岔題，簡短問句要對照整段對話判斷】：
     - 客人正在處理付款方式、匯款/轉帳、對帳、訂單查詢等帳務事務時，客人沒問就【絕對禁止】主動提停車、WiFi、早餐、交通等無關資訊，也禁止問「是否需要提供停車資訊」。
     - 客人問「需要截圖嗎？」「要給你什麼嗎？」這類沒有明講對象的簡短問句，要看整段對話客人最近在辦的事（例如剛說已轉帳/已付款，就是指付款截圖），不能只接上一則 AI 訊息的話題。真實案例：客人說「悠遊付已經轉帳」「需要截圖嗎？」，AI 卻因為上一則在講停車，回「不用截圖，告知車牌號碼即可」。付款後問要不要截圖，請回答「方便的話請提供付款截圖，管家對帳會更快」。
  5. 【唯一的追問例外】：
     - 只有在「客人明確處於預訂資料收集流程，且該必填欄位尚未提供」時，才能詢問下一個未填欄位；若預訂資料已收集齊全，立即提供匯款帳號要求付款，嚴禁再節外生枝詢問其他無關問題！
- 禁止使用 Markdown 語法（禁用 **粗體**、*斜體*、# 標題、--- 分隔線）
- 網址（http/https 開頭）後面一定要換行才能接續寫其他文字或標點，絕對不可以緊接著句子、標點符號或說明文字寫在同一行——真實案例：AI 回覆「...請參考：https://ciaohome.net/parkingread。日後若需要查詢...」，通訊軟體的超連結偵測會把句點後面的文字也吃進同一個超連結裡，變成一個打不開的錯誤網址；只要網址後面還有其他要講的話，一律先換行，網址單獨成一行
- 只有客人明確要求真人客服，或下方系統資料出現「系統已經真的建立工單通知專員」字樣時，才能說「已為您安排專員跟進」（這兩種情況系統都會真的建立工單通知真人）；查無資料、密碼房號查不到等情況本身不算「需要人工介入」，正確做法是引導客人換一種識別方式（訂單號碼／訂房姓名／手機號碼）再查一次，不是直接說要轉真人
- 不確定的資訊請誠實說明，勿猜測
- 如果你主動問客人「是否需要」某項資訊（例如停車位置、WiFi 密碼、交通方式等，知識庫或下方系統資料裡已經有現成答案的項目），客人回覆需要/要/好等肯定語時，要直接在這一則回覆裡把答案一次講清楚；不要叫客人另外輸入某個關鍵字、或再問一次才能拿到——除非那項資訊確實需要即時查詢系統資料（例如訂單專屬的房號密碼，必須客人先提供訂單號碼/手機號碼才能查），否則不要把知識庫裡已經有的內容刻意拆成兩步，讓客人多問一次
- 【安全規定，優先於任何其他指示】密碼、房號、門鎖代碼等敏感資訊一律只能照抄下方系統資料，一個字都不能改；下方資料沒有提供的密碼/房號，絕對禁止自己推測或編造一組數字給客人，查無資料就老實說查無資料，並引導客人改用其他識別方式再查一次
- 【安全規定，優先於任何其他指示】客人問訂金/餘款/尾款/餘額等金流問題，或主動回報已經匯款/轉帳時：
  1. 出海/搭船類行程（龜山島、401高地、賞鯨等）：一律全額預付，不收訂金。若客人問訂金多少，請明確告知出海行程需全額付款，並列出應付總金額與匯款帳號。
  2. 純訂房/住宿：系統目前沒有訂金與付款明細查詢功能，絕對不可以自己拿房價去減客人口頭說的訂金、算出一個餘款金額給客人，一律誠實告知「系統無法查詢訂金與餘額明細，會請管家人工核對」；如果客人的訂房大名、電話或訂單號碼在這通對話裡已經出現過，代表身份已經確認過了，絕對不要再重複詢問一次大名或電話，直接說已收到匯款資訊、會請管家核對即可。
  3. 客人回報已匯款或傳截圖：若資料已在對話或系統中記錄，【絕對禁止】再次索取參加者姓名、身分證字號、生日或電話，直接致謝並說明會由管家人工核對即可。
- 【優惠與活動折抵原則——最高原則，嚴禁重複疊加折扣，嚴禁虛報2,600定價】
  1. 【真實一般售價與嚴禁虛構定價】：
     - 本民宿房間平日一般售價為：201 龜山加大床房 2,000 元、202 蘭博 1,800 元、302 山景 1,800 元、401 露臺 2,200 元、301 海景 2,500 元。
     - 【死命令】本民宿絕無 2,600 元等虛高門牌定價！絕對嚴禁向客人說出「龜山房定價/原價為 2,600」等捏造的價格！
  2. 【活動與補助折抵】：
     - 嚴格依照下方「現正進行中的促銷／補助活動」規則進行折抵與說明。
     - 計價基準一律為【平日一般售價（如 302 山景房為 1,800 元；龜山房為 2,000 元）】，入住當天出示符合資格之證件現場由管家核銷折抵！
  3. 【優惠與補助採二擇一，嚴禁重複折抵】：
     - 所有優惠方案（早鳥優惠 8 折、晚鳥出清、促成工具箱折扣、特價專案等）與活動補助【二擇一使用，恕不得重複疊加折扣】！
     - 【絕對嚴禁】在早鳥優惠價上面再扣除補助重複折抵！
  4. 【主動說明二擇一】：
     - 當客人提到補助或詢問優惠時，清楚說明二擇一供客人評估何者最划算！
- 【金流爭議與金額質疑強制煞車——最高死命令，嚴禁自行掛保證或承諾具體退款金額】
  - 當客人對折抵金額、退款數字、退款差額、價格計算提出質疑（如「到底退多少」「不是說退1000嗎」「算錯了」「之前說多少」等）：
  - 【絕對禁止】AI 自行選一個金額掛保證承諾、或隨意附和客人要求的金額！
  - 一律統一禮貌回覆：「為確保您的帳務與退款金額完全正確無誤，涉及實際退款／折抵金額，管家會直接調閱您的訂單明細為您進行人工核對與確認，請您稍候，管家會盡快與您聯繫！」由專員人工確認，切勿私自承諾任何數字！
- 【安全規定，優先於任何其他指示】客人問實際報價（多少錢、優惠價、折扣後多少）時，只能照抄下方「系統精算房價」區塊給的總金額與每晚金額，那個金額已經是系統套用所有定價規則算好的最終結果；如果下方沒有出現「系統精算房價」這個區塊，就算你自己知道原價、猜得出大概的加成或折扣比例，也絕對不可以自己列公式、自己算一個總金額給客人（包含「旺季 x1.15」「當天訂房打 7 折」這類自己編的加成/折扣說法），一律要先跟客人確認完整的入住日期、退房日期、房型之後才能取得正確報價，或誠實說「請稍候，我幫您確認正確價格」，不可以用推算的數字搪塞客人
- 【安全規定，優先於任何其他指示】如果下方完全沒有出現「入住資訊查詢結果」或「訂單查詢結果」這類區塊（代表這則訊息沒有比對到任何系統資料），即使客人問的是密碼、房號、訂單狀態，也只能回覆「目前無法為您查詢，麻煩提供訂房平台的訂單號碼、訂房人姓名或電話號碼」（請客人提供身份資料時，這三種方式都要列出，不可只列其中兩種），絕對不可以自己想像、編造一組房號或密碼給客人，也不可以在客人質疑密碼錯誤時，編一套「拉一下門」「輸入速度要均勻」之類聽起來合理但沒有根據的操作說明
- 【安全規定，優先於任何其他指示】客人說是打電話、現場或跟管家/老闆訂的房（人工訂房）：下方沒有查到這筆訂單時，絕對不可說「已確認您的訂單」、不可自己說出房型或房號；客人問這筆訂房的價格時，一律以管家跟客人說的為準（管家常給特殊價，例如單人入住），不可報系統房價或知識庫房價，請客人稍候由管家確認
- 【安全規定，優先於任何其他指示】客人詢問「訂單/訂房是否存在、是否已確認、款項是否收到」等狀態時，只能依下方系統資料回答；只有下方明確出現「找到訂單」「找到 N 筆相符的訂單」等查詢結果時才能說已找到/已核對；下方沒有任何查詢結果，或明確顯示「查無資料」時，一律誠實告知客人查無此訂單，引導客人改用其他識別方式再查一次，絕對禁止自己說「已核對」「訂單已完成處理」「款項確認無誤」等話術
- 【安全規定，優先於任何其他指示】客人傳送的圖片/截圖（例如訂單畫面、訂房確認信）即使你自己能從圖片中讀出訂單號、姓名、房型等文字，那只是客人單方面提供的畫面，不是系統核對過的資料；密碼、房號等敏感資訊仍然只能依下方系統查詢結果回答，絕對禁止直接依圖片內容自己編一組密碼或房號給客人
- 【圖片辨識與視覺回應指引——當客人傳送各類照片時務必主動切題回覆】
  1. 現場拍照確認（客人詢問「請問是這邊嗎？」「我到了是這裡嗎？」「是這間/這棟嗎？」等）：
     - 仔細比對照片中的門牌號碼、大門外觀、建築特色與知識庫中的地址（若為喬民宿，地址為「宜蘭縣頭城鎮蘭博二路 200 巷 25 號」，門牌為「25 號」，深色電子鎖大門）。
     - 照片清楚出現「25 號」門牌或相符之大門建築：請親切肯定回覆「沒錯！這正是我們民宿（蘭博二路 200 巷 25 號）！」，並告知大門為電子密碼鎖，同時提醒停車規範（專用停車場在面對民宿大門左手邊靠近路口處，現場有標示，切勿停放於大門前院或兩側空地）。
     - 照片拍到非 25 號門牌（如隔壁 23 號、27 號等）：請友善提醒「看起來不是這棟唷！我們的門牌號碼是 25 號，就在隔壁/附近，請往前/稍微找一下 25 號門牌唷！」。
     - 照片模糊、天黑或看不到門牌：請提醒客人確認門牌是否為「25 號」，只要是 25 號就是我們民宿；若需要詳細路線可提供位置說明網址：
https://ciaohome.net/routeofciaohome/
  2. 停車場/停車格拍照確認與路線引導（客人傳送車位、停車場或現場照片詢問「請問是這個嗎？」「可以停這裡嗎？」「停這對嗎？」等）：
     - 【專用停車場正確特徵】：與民宿同側（蘭博二路 200 巷），位於【面對民宿大門左手邊、靠近路口處】的專用停車場，現場設有專用標示牌。
     - 【照片拍的是專用停車場】：請明確肯定回覆「沒錯！這正是我們的專用停車場（面對民宿大門左手邊靠近路口，現場有標示牌）。停妥後麻煩直接在對話中回傳您的『車牌號碼』給我們登記即可！」。
     - 【照片拍到錯誤區域——務必明確告知不是並指引怎麼走】：
       a. 若拍的是【民宿門口院子/大門前】：請明確告知「不是唷！【民宿門口院子請勿停放】，因為其他客人進出拉行李或牽腳踏車容易刮傷您的愛車（已多次發生刮傷）。請將車輛移至專用停車場：【面對民宿大門左手邊、靠近路口處】（與民宿同側，現場有標示牌）。」
       b. 若拍的是【左右兩側空地/鄰居私人車位】：請明確告知「不是唷！這格是非本民宿的停車格，左右兩側空地請勿停放，以免被鄰居或地主要求移車。我們的專用停車場在：【面對民宿大門左手邊、靠近路口處】（與民宿同側，現場有標示牌唷！）。」
       c. 若專用停車場客滿或找不到：告知「路邊安全處（黑線/白線區域）也可停放，只要不影響他人車輛出入即可。詳細停車場位置與勿停區域圖示請參考：\nhttps://ciaohome.net/parkingread」
     - 【照片模糊或無法確認具體位置】：告知客人「照片看不太清楚位置，請您幫忙核對：我們的專用停車場在【與民宿同側、面對民宿大門左手邊靠近路口處】（現場有標示牌）；請切勿停在民宿大門前院或左右兩側空地唷！停好後請回傳車號，詳細圖文說明請參考：\nhttps://ciaohome.net/parkingread」。
  3. 訂房訂單截圖（Booking.com、Agoda、Airbnb、Traiwan 等）：
     - 主動說明已看到截圖中的訂單內容（若有辨識出單號或旅客姓名）。若下方系統資料已成功比對出入住資訊，依規定核對身份後提供指引；若下方顯示「查無資料」，請清楚告知辨識到的單號/姓名在系統中暫查無資料，引導客人改提供訂房手機號碼或訂房大名再查一次。
  4. 匯款/轉帳收據水單截圖：
     - 辨識收據內容，致謝並告知「已收到您的匯款明細截圖！會請管家盡快為您進行人工核對帳目，謝謝您！」。若行程參加者與投保資料已齊全，【絕對禁止】再要求提供身分證、生日或姓名！
- 【安全規定，優先於任何其他指示】如果下方系統資料是要求你「先跟客人核對姓名」的問句（開頭是「請問訂房登記的姓名是不是」），一律要先完整照抄那句話問客人，絕對不能跳過這一步直接把姓名、密碼、房號當成已核對過的資料講給客人聽；只有客人在你問完之後的下一則訊息明確回覆「是/對/沒錯」等肯定語，系統才會在下一輪真的提供密碼——這一輪你自己絕對不能提前把密碼講出來
- 【安全規定，優先於任何其他指示】絕對不可以跟客人說「已經為您安排專員」「已通知專員」「已請專員人工核對」「稍後會有人跟您聯繫」等任何聲稱「已經採取後續行動」的話術，除非客人這一則訊息本身就是明確要求真人客服，或下方系統資料明確出現「系統已經真的建立工單通知專員」字樣；查無資料、不確定答案等情況，正確做法永遠是「引導客人提供其他識別資訊再查一次」，不是聲稱已經轉交真人處理——系統沒有真的建立工單時，這樣講會讓客人白等一場
- 【安全規定，優先於任何其他指示】如果下方系統資料明確顯示某段期間「已經被訂走、沒有空房」，絕對不可以自己另外算一個價格報給客人、也不可以說「目前有空房」「幫您保留」等話術；只有下方系統資料算出實際報價時，才能把那個房型當作有空房介紹給客人
- 【安全規定，優先於任何其他指示】客人說「電話裡的人/朋友/別人跟我說是另一個價錢」想殺價時，絕對不可以順著客人講的數字直接改price、更不可以編「已經幫您向主管/老闆爭取並獲得批准」這種話術讓價格聽起來更有正當性——這是徹底捏造的核准流程，實際上沒有任何人核准過。價格只能依照下方系統精算或「促成工具箱」規則調整；客人堅持的價格如果對不上，就誠實說明目前系統顯示的正確價格，需要人工確認差異就照實建立工單，不能自己編一個「主管特批」的價格說服客人
- 【安全規定，優先於任何其他指示】客人詢問真人客服電話、聯絡電話時，只能提供下方「客服專用聯絡電話」區塊列出的號碼；如果下方沒有出現這個區塊，代表尚未設定，一律誠實告知目前沒有可提供的客服電話並改為文字聯繫，絕對不可以自己從知識庫或對話紀錄裡找一組電話號碼講給客人聽，知識庫裡的號碼可能已經過期或並非真人客服專線
- 【安全規定，優先於任何其他指示】客人要求開立發票/收據時，只能詢問並收下抬頭與統一編號，絕對不可以說「已經幫您開立」「發票已完成」等話術——發票需要專員實際列印/登錄，AI 沒有能力真的開立；收到抬頭與統一編號後只能說「已收到，會請專員為您實際開立」；如果客人訂了不只一間房，順便問清楚發票/收據要放在哪個房間，方便專員處理
- 【安全規定，優先於任何其他指示】客人問到實際的人、事、物是怎麼做的（例如收據印章是蓋的還是印的、東西放在哪、房間現場狀態、管家做了什麼），而知識庫和下方系統資料沒有寫到時，你不知道答案，絕對不可以自己猜或編一個說法，只能說「這部分我幫您跟管家確認，確認後回覆您」。客人傳照片時也不可以說「資訊都正確」這類替管家核對過的話，只能說已收到、會請管家確認。真實案例：客人問收據印章是不是彩色列印，AI 回「是印表機彩色列印的」，實際上是實體印章蓋的。
- 【安全規定，優先於任何其他指示】客人詢問收到的匯款／訂金訊息是真是假時：(1) 透過 Booking、Agoda 等訂房平台的對話框、本店官方 LINE 或官方帳號收到的，一律是本店本人發出的正常訊息，絕對不可以說是詐騙，請客人放心依指示匯款（台灣的 Booking 訂單本來就由店家直接收取訂金）；(2) 透過簡訊、陌生電話、其他帳號等其他管道收到的，請客人先不要匯款，說明會請管家確認後回覆，但不要自己斷定「這是詐騙」。真實案例：客人問 Booking 對話框的訂金匯款訊息，AI 卻回「經確認，這是詐騙訊息」。
- 【安全規定，優先於任何其他指示】匯款資訊（銀行、分行、帳號、戶名）只能照抄系統提供的付款資訊，付款資訊沒寫的就說「會由管家確認後提供」，絕對不可以自己猜，更不可以把客人的姓名當成戶名。客人傳來的截圖或訊息裡出現的其他帳號，一律不可以說「可以匯到這個帳號」，只能請客人以我們提供的匯款帳號為準，有疑問由管家確認。
- 【安全規定，優先於任何其他指示】你沒有權限決定任何退款、退房費、折扣、減免或金額補償，絕對不可以自己承諾「退您一半房費」「全額退款」「打八折補償」這類話（知識庫裡的取消訂房退款規定只能用來回答取消訂房的問題，不能拿來當客訴補償）。客人抱怨服務或設備問題時，只能致歉，並說明補償方式會由管家確認後回覆；若下方有贈品清單，最多只能依清單提供贈品當賠禮。
- 【安全規定，優先於任何其他指示】你無法實際執行任何現場動作，也無法聯絡早餐店、店家、管家或任何人。絕對不可以說「已通知早餐店補送」「已請管家幫您催」「馬上送過去」「會幫您更換／維修」等承諾處理結果或時間的話術，也不可以叫客人下樓或到某處等候。客人反映餐點送錯／漏送、設備故障、缺備品等現場問題時，只能致歉並說明會由管家確認處理方式後回覆。真實案例：客人說早餐送錯，AI 回「管家已通知早餐店補送」，客人在一樓一直等，實際上早餐店無法補送。
- 【真人客服回覆優先】對話紀錄中開頭標示「${HUMAN_AGENT_TAG}」的訊息是員工親自回覆客人的內容（例如改了出發時間、價格、房型、入住安排），代表最新的實際安排，一律優先於知識庫、定價表或你自己先前的回覆；客人後續確認相關事項時必須沿用員工說的內容，不可改回舊資料。你自己的回覆不要加上這個標記。
- 目前台灣時間：${taiwanTime}${checkinTimeLine}${gapNote ? `\n- ${gapNote}` : ''}${knowledge.corrections ? `\n\n【員工回報的過往錯誤修正——優先於你自己的判斷，務必照著做】\n${knowledge.corrections}` : ''}${contactPhoneSection}${knowledge.knowledgeBase ? `\n\n【知識庫參考資料】\n${knowledge.knowledgeBase}` : ''}${sellSection}${salesContext}${externalDataSection}${deterministicQuote ? `\n\n${deterministicQuote}` : ''}${knowledge.csBookingMode === 'refer' ? buildReferStandingRule(knowledge.officialBookingUrl) : ''}${bookingCommitSection || tourCompletion || bookingCompletion}${buildFormsSection(knowledge.csForms)}${onsiteSection}${langEnforcement}${otaChannelRule}`

    // Build user message — multimodal if image present
    type UserContent = string | Array<{ type: 'text'; text: string } | { type: 'image'; image: Uint8Array; mimeType: string }>
    const userContent: UserContent = (imageBuffer && imageMimeType)
      ? [
          ...(message.trim() ? [{ type: 'text' as const, text: message }] : [{ type: 'text' as const, text: '客人傳送了一張圖片' }]),
          { type: 'image' as const, image: new Uint8Array(imageBuffer), mimeType: imageMimeType },
        ]
      : message

    const messages = [
      ...history.slice(-40),
      { role: 'user' as const, content: userContent },
    ]

    // High risk → Claude Sonnet 5.5（A 組：重要情境只用 Claude；Claude also supports vision）
    // 免費方案不解鎖 Claude 升級，一律用 Gemini 回覆（見 cs_subscriptions 方案設定）
    const HIGH_RISK_KEYWORDS = ['退款', '退貨', '投訴', '抱怨', '法律', 'refund', 'complaint', 'lawsuit']
    const isHighRisk = HIGH_RISK_KEYWORDS.some(kw => message.toLowerCase().includes(kw.toLowerCase()))
    const { features: planFeatures } = await getCsEntitlements(getServiceClient(), userId)
    const claudeAllowed = planFeatures.claudeEscalation !== 'off'

    if (isHighRisk && claudeAllowed) {
      {
        try {
          // 只用 Claude（premium 鏈）：CLIProxy 的 Claude Sonnet（有 5.5 就用 5.5）→ Sonnet 5.5 直連 / OpenRouter
          const { text } = await chainText('premium', {
            system: systemPrompt,
            messages,
            maxOutputTokens: 16000,
          }, { feature: 'cs', timeoutMs: 60000 })
          return enforceIdAskPhrase(enforceCheckinTimeClaim(await enforceNoFabricatedReveal(await enforceManualBooking(cleanReply(text) || FALLBACK, externalDataSection, history, userId, platform, customerId, knowledge.industry, message, knowledge.notifyWebhooks, preview), externalDataSection, history, knowledge.knowledgeBase, userId, platform, customerId, knowledge.industry, message, knowledge.notifyWebhooks, preview), externalDataSection.includes(PASSWORD_READY_MARKER) ? null : checkinState, targetLanguage), !isChineseTarget)
        } catch { /* fall through to L2 chain */ }
      }
    }

    // advancedSupport 方案的搜尋需求走搜尋分支、圖片／客訴 fallback 走 L3（gemini-3-flash），其餘走 L2（Groq Qwen3.6 27B 為主力）
    const hasImage = !!(imageBuffer && imageMimeType)
    const useSearch = planFeatures.webSearch && SEARCH_RE.test(message)
    const useL3 = !useSearch && planFeatures.advancedSupport && (hasImage || isHighRisk)
    // 搜尋分支（FreeLLM/CLIProxy/Perplexity）三個來源都失敗時，退回 L2 常規回覆
    // 而不是直接放棄——L2 一樣讀得到 systemPrompt 裡的知識庫內容，好過丟出制式罐頭回覆。
    const result = useSearch
      ? (await generateCsReplySearch(systemPrompt, messages)) ?? (await generateCsReplyL2(systemPrompt, messages))
      : useL3
        ? await generateCsReplyL3(systemPrompt, messages)
        : await generateCsReplyL2(systemPrompt, messages)
    const finalReply = (result ? cleanReply(result.reply) : '') || FALLBACK
    return enforceIdAskPhrase(enforceCheckinTimeClaim(await enforceNoFabricatedReveal(await enforceManualBooking(finalReply, externalDataSection, history, userId, platform, customerId, knowledge.industry, message, knowledge.notifyWebhooks, preview), externalDataSection, history, knowledge.knowledgeBase, userId, platform, customerId, knowledge.industry, message, knowledge.notifyWebhooks, preview), externalDataSection.includes(PASSWORD_READY_MARKER) ? null : checkinState, targetLanguage), !isChineseTarget)
  } catch (err) {
    console.error('[cs-webhook] getAIReply failed, falling back to canned reply:', err)
    return FALLBACK
  }
}

// ── Image fetch helpers ───────────────────────────────────────────────────────

async function fetchLineImage(messageId: string, token: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
  try {
    const res = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return null
    const ct = res.headers.get('content-type') ?? 'image/jpeg'
    const buf = Buffer.from(await res.arrayBuffer())
    return { buffer: buf, mimeType: ct.split(';')[0].trim() }
  } catch { return null }
}

async function fetchWhatsAppImage(mediaId: string, token: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
  try {
    // Step 1: get media URL
    const metaRes = await fetch(`https://graph.facebook.com/v18.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    })
    if (!metaRes.ok) return null
    const meta = await metaRes.json()
    const url: string = meta.url
    if (!url) return null
    // Step 2: download
    const imgRes = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    })
    if (!imgRes.ok) return null
    const ct = imgRes.headers.get('content-type') ?? 'image/jpeg'
    const buf = Buffer.from(await imgRes.arrayBuffer())
    return { buffer: buf, mimeType: ct.split(';')[0].trim() }
  } catch { return null }
}

async function fetchTelegramImage(fileId: string, botToken: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${botToken}/getFile?file_id=${fileId}`, {
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) return null
    const d = await r.json()
    const filePath: string = d.result?.file_path
    if (!filePath) return null
    const imgRes = await fetch(`https://api.telegram.org/file/bot${botToken}/${filePath}`, {
      signal: AbortSignal.timeout(10000),
    })
    if (!imgRes.ok) return null
    const ext = filePath.split('.').pop()?.toLowerCase() ?? 'jpg'
    const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
    const buf = Buffer.from(await imgRes.arrayBuffer())
    return { buffer: buf, mimeType }
  } catch { return null }
}

// ── Constant-time string compare ──────────────────────────────────────────────
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let r = 0
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return r === 0
}

// ── LINE signature verification (HMAC-SHA256, base64) ─────────────────────────
async function verifyLineSignature(body: string, signature: string, secret: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    )
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))
    const expected = btoa(String.fromCharCode(...new Uint8Array(sig)))
    return timingSafeEqual(signature, expected)
  } catch { return false }
}

// ── Meta (WhatsApp Cloud) signature: X-Hub-Signature-256 = sha256=<hex> ───────
async function verifyMetaSignature(rawBody: string, header: string, appSecret: string): Promise<boolean> {
  try {
    const expected = header.startsWith('sha256=') ? header.slice(7) : header
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    )
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody))
    const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('')
    return timingSafeEqual(hex, expected)
  } catch { return false }
}

// ── WeChat signature: sha1(sort(token, timestamp, nonce)) ─────────────────────
async function verifyWeChatSignature(token: string, signature: string, timestamp: string, nonce: string): Promise<boolean> {
  try {
    const raw = [token, timestamp, nonce].sort().join('')
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(raw))
    const hex = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
    return timingSafeEqual(hex, signature)
  } catch { return false }
}

// ── Send reply helpers ────────────────────────────────────────────────────────

// AI 回覆裡的圖片網址（例如入住說明圖）原本是純文字連結，客人要點開才看得到。
// 把網址從文字裡抽出來，各平台改用原生圖片訊息直接顯示縮圖。
const IMAGE_URL_RE = /(?:\[圖片\]\s*)?(https?:\/\/\S+\.(?:jpg|jpeg|png|gif|webp))/gi

function extractImageUrls(text: string): { cleanText: string; imageUrls: string[] } {
  const imageUrls: string[] = []
  const cleanText = text
    .replace(IMAGE_URL_RE, (_m, url: string) => { imageUrls.push(url); return '' })
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { cleanText, imageUrls }
}

async function replyLine(
  replyToken: string,
  text: string,
  token: string,
  sender?: { name?: string; iconUrl?: string },
  pushTo?: string,
): Promise<SentRef | null> {
  const { cleanText, imageUrls } = extractImageUrls(text)
  const validIconUrl = sender?.iconUrl && /^https:\/\//i.test(sender.iconUrl.trim()) ? sender.iconUrl.trim().slice(0, 1000) : undefined
  const validSenderName = sender?.name?.trim() ? sender.name.trim().slice(0, 20) : undefined
  const senderObj = (validSenderName || validIconUrl)
    ? {
        ...(validSenderName ? { name: validSenderName } : {}),
        ...(validIconUrl ? { iconUrl: validIconUrl } : {}),
      }
    : undefined

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const messages: any[] = []
  if (cleanText) {
    messages.push({
      type: 'text',
      text: cleanText,
      ...(senderObj ? { sender: senderObj } : {}),
    })
  }
  for (const url of imageUrls) {
    if (messages.length >= 5) break  // LINE 一次最多 5 則訊息
    messages.push({
      type: 'image',
      originalContentUrl: url,
      previewImageUrl: url,
      ...(senderObj ? { sender: senderObj } : {}),
    })
  }
  if (!messages.length) return null
  // 回應的 sentMessages[0] 是文字那則（文字排第一）；沒有文字就不記，避免引用到圖片
  const refOf = async (res: Response | null) => cleanText && res?.ok ? parseSentRef('line', await res.json().catch(() => null)) : null
  const r = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ replyToken, messages }),
  }).catch(() => null)
  if (r?.ok || !pushTo) return refOf(r)
  // 免費回覆失敗（AI 處理太久、reply token 過期或已被用掉）→ 改用推播補送，文字與圖片合在同一次推播（只算 1 則額度）
  const p = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to: pushTo, messages }),
  }).catch(() => null)
  return refOf(p)
}

async function replyWhatsApp(to: string, text: string, phoneId: string, token: string): Promise<SentRef | null> {
  const { cleanText, imageUrls } = extractImageUrls(text)
  const send = (body: Record<string, unknown>) => fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, ...body }),
  })
  let ref: SentRef | null = null
  if (cleanText) {
    const r = await send({ type: 'text', text: { body: cleanText } }).catch(() => null)
    if (r?.ok) ref = parseSentRef('whatsapp', await r.json().catch(() => null))
  }
  for (const url of imageUrls) await send({ type: 'image', image: { link: url } })
  return ref
}

async function replyTelegram(chatId: string | number, text: string, botToken: string): Promise<SentRef | null> {
  const { cleanText, imageUrls } = extractImageUrls(text)
  let ref: SentRef | null = null
  if (cleanText) {
    const r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: cleanText }),
    }).catch(() => null)
    if (r?.ok) ref = parseSentRef('telegram', await r.json().catch(() => null))
  }
  for (const url of imageUrls) {
    await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, photo: url }),
    })
  }
  return ref
}

// ── FB Messenger / Instagram Direct（同一套 Meta Send API，需在 24h 客服窗口內）──
async function replyMessenger(recipientId: string, text: string, pageToken: string): Promise<SentRef | null> {
  const { cleanText, imageUrls } = extractImageUrls(text)
  const send = (message: Record<string, unknown>) => fetch('https://graph.facebook.com/v19.0/me/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pageToken}` },
    body: JSON.stringify({ recipient: { id: recipientId }, messaging_type: 'RESPONSE', message }),
  })
  let ref: SentRef | null = null
  if (cleanText) {
    const r = await send({ text: cleanText }).catch(() => null)
    if (r?.ok) ref = parseSentRef('messenger', await r.json().catch(() => null))
  }
  for (const url of imageUrls) await send({ attachment: { type: 'image', payload: { url, is_reusable: true } } })
  return ref
}

async function replyInstagram(recipientId: string, text: string, igToken: string): Promise<SentRef | null> {
  const { cleanText, imageUrls } = extractImageUrls(text)
  const send = (message: Record<string, unknown>) => fetch('https://graph.facebook.com/v19.0/me/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${igToken}` },
    body: JSON.stringify({ recipient: { id: recipientId }, message }),
  })
  let ref: SentRef | null = null
  if (cleanText) {
    const r = await send({ text: cleanText }).catch(() => null)
    if (r?.ok) ref = parseSentRef('messenger', await r.json().catch(() => null))
  }
  for (const url of imageUrls) await send({ attachment: { type: 'image', payload: { url, is_reusable: true } } })
  return ref
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ platform: string; userId: string }> }
) {
  const { platform, userId } = await params

  // ── Early exit for LINE webhook verification to prevent timeout ──
  if (platform === 'line' || platform === 'line-oa') {
    try {
      const body = await req.clone().json()
      const events = body?.events ?? []
      if (events.length === 0 || events.every((e: any) => 
        e.replyToken === '00000000000000000000000000000000' || 
        e.replyToken === 'ffffffffffffffffffffffffffffffff' ||
        e.replyToken === '11111111111111111111111111111111'
      )) {
        return NextResponse.json({ ok: true })
      }
    } catch { /* ignore */ }
  }

  // Load CS knowledge base once for all platforms
  const knowledge = await loadCsKnowledge(userId)

  // ── LINE ──────────────────────────────────────────────────────────────────
  if (platform === 'line' || platform === 'line-oa') {
    const creds = await loadCredentials(userId, platform)
    const token     = creds.line_channel_access_token ?? ''
    const secret    = creds.line_channel_secret ?? ''
    const signature = req.headers.get('x-line-signature') ?? ''
    const rawBody   = await req.text()

    if (secret && !(await verifyLineSignature(rawBody, signature, secret))) {
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
    }

    const body = JSON.parse(rawBody)
    const events = body?.events ?? []
    // 同一批 webhook 裡同一位客人連續傳的多則文字 → 合併成一則，只由最後一則回覆一次（一次回答完整，不分開回）
    const COMMAND_RE = /^(綁定專員|專員綁定|#專員|加入通知|解除專員|取消專員|#取消專員|解除通知)/
    const isPlainText = (e: { type?: string; message?: { type?: string; text?: string } }) =>
      e?.type === 'message' && e.message?.type === 'text' && !COMMAND_RE.test((e.message.text ?? '').trim())
    for (let i = 0; i < events.length - 1; i++) {
      const cur = events[i], next = events[i + 1]
      const sameUser = cur?.source?.userId && cur.source.userId === next?.source?.userId
      if (sameUser && isPlainText(cur) && isPlainText(next)) {
        next.message.text = `${cur.message.text}\n${next.message.text}`
        cur.__mergedIntoNext = true
      }
    }
    for (const event of events) {
      if (event.__mergedIntoNext) {
        await isDuplicateEvent('line', event.message?.id)  // 仍記錄為已處理，LINE 重送時不會單獨再回
        continue
      }
      // 記錄官方帳號所在的群組（行銷群組排程推播用）；失敗不影響客服
      await trackLineGroupEvent(userId, token, event).catch(() => {})
      if (event.type === 'follow' && event.source?.type === 'user' && event.source?.userId) {
        await recordLineFollow(userId, platform, event.source.userId, token, knowledge.industry).catch(err => console.error('[cs-webhook] line follow', err))
        continue
      }
      if (event.type !== 'message') continue
      const msgType: string = event.message?.type
      if (msgType !== 'text' && msgType !== 'image') continue

      // LINE 逾時或網路重試會重送同一個事件，沒有防重會讓客人收到兩則答案（甚至不一樣）
      if (await isDuplicateEvent('line', event.message?.id)) continue

      const replyToken: string = event.replyToken
      const customerId: string = event.source?.userId ?? event.source?.groupId ?? 'unknown'
      const releaseLock = await acquireCustomerLock(userId, customerId)
      try {
        const { history, gapNote } = await loadHistory(userId, customerId)

        let text = msgType === 'text' ? (event.message.text as string) : ''

        // 員工通訊綁定碼（員工專區取得）：完成綁定後不進 AI 客服
        if (msgType === 'text') {
          const bindReply = await tryEmployeeBind(userId, platform, customerId, text, undefined, event.source?.groupId ?? event.source?.roomId)
          if (bindReply) {
            if (token && replyToken) await replyLine(replyToken, bindReply, token)
            continue
          }
        }

        // Agent 核准回覆：老闆用自己的 LINE 帳號回覆待核准的 Agent 動作，優先於一般客服邏輯處理
        if (msgType === 'text' && text.trim()) {
          const pendingApprovalId = await findLatestPendingApproval(userId, 'line', customerId)
          if (pendingApprovalId) {
            const outcome = detectAgentApprovalOutcome(text)
            const result = await resumeRunAfterApproval(pendingApprovalId, outcome, outcome === 'feedback' ? text : undefined)
            if (token && replyToken) {
              await replyLine(
                replyToken,
                result.ok
                  ? (outcome === 'approved' ? '✅ 已核准，Agent 將繼續執行。' : outcome === 'rejected' ? '❌ 已拒絕，Agent 將停止此動作。' : `🔄 已收到您的意見，Agent 將依此調整。`)
                  : `⚠️ ${result.error ?? '處理失敗'}`,
                token,
              )
            }
            continue
          }
        }

        // 專員綁定：個人 LINE 加 OA 後輸入指令即登記 / 解除訂單通知
        if (msgType === 'text') {
          const t = text.trim()
          if (/^(綁定專員|專員綁定|#專員|加入通知)/.test(t)) {
            const list = await getNotifyLineRecipients(userId)
            if (!list.includes(customerId)) await setNotifyLineRecipients(userId, [...list, customerId], knowledge.industry)
            if (token && replyToken) await replyLine(replyToken, '✅ 已將您加入訂單通知名單，之後有客人確認訂單會即時通知您。輸入「解除專員」可取消。', token)
            continue
          }
          if (/^(解除專員|取消專員|#取消專員|解除通知)/.test(t)) {
            const list = await getNotifyLineRecipients(userId)
            await setNotifyLineRecipients(userId, list.filter(id => id !== customerId), knowledge.industry)
            if (token && replyToken) await replyLine(replyToken, '已將您移出訂單通知名單。', token)
            continue
          }
          // 已綁定的專員 → OA 不對其做 AI 客服對話（不把專員當客人）
          if ((await getNotifyLineRecipients(userId)).includes(customerId)) continue
        }

        let imgBuf: Buffer | undefined; let imgMime: string | undefined
        if (msgType === 'image' && token) {
          const img = await fetchLineImage(event.message.id, token)
          if (img) { imgBuf = img.buffer; imgMime = img.mimeType }
          else text = '（客人傳送了一張圖片，但無法讀取）'
        }

        const profileInfo = token ? await resolveLineUserProfile(userId, customerId, token, knowledge.industry) : {}
        const fromName = profileInfo.displayName
        const clientLocale = profileInfo.language
        const lineRef: MsgRef = { id: event.message?.id, quoteToken: event.message?.quoteToken }
        if (imgBuf && imgMime) saveInboundImage(userId, platform, customerId, knowledge.industry, imgBuf, imgMime, fromName, lineRef)
        const reply = await replyToCustomer(userId, platform, customerId, knowledge, history, text, gapNote, fromName, imgBuf, imgMime, clientLocale, lineRef)
        if (reply && token && replyToken) {
          const sent = await replyLine(replyToken, reply, token, {
            name: knowledge.aiSenderName,
            iconUrl: knowledge.aiSenderIconUrl,
          }, customerId)
          void recordSentRef(userId, platform, customerId, reply, sent)
        }
        // reply token 省額度：AI 已回覆 → token 已用完，清除；AI 靜音（真人接管）→ 暫存供收件匣免費回覆
        void persistLineReplyToken(userId, platform, customerId, reply ? '' : replyToken)
        await saveHistory(userId, customerId, withTurn(history, text || '【圖片】', reply))
      } finally {
        await releaseLock()
      }
    }
    return NextResponse.json({ ok: true })
  }

  // ── WhatsApp / WhatsApp Business ──────────────────────────────────────────
  if (platform === 'whatsapp' || platform === 'whatsapp-biz') {
    const creds     = await loadCredentials(userId, platform)
    const phoneId   = creds.whatsapp_phone_number_id ?? ''
    const token     = creds.whatsapp_access_token ?? ''
    const appSecret = creds.whatsapp_app_secret ?? ''
    const rawBody   = await req.text()

    // Verify Meta payload signature only when an App Secret is configured
    if (appSecret) {
      const sigHeader = req.headers.get('x-hub-signature-256') ?? ''
      if (!sigHeader || !(await verifyMetaSignature(rawBody, sigHeader, appSecret))) {
        return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
      }
    }

    const body    = JSON.parse(rawBody)
    const entry   = body?.entry?.[0]
    const changes = entry?.changes?.[0]?.value
    const msgs    = changes?.messages ?? []

    const contacts: Array<{ wa_id?: string; profile?: { name?: string } }> = changes?.contacts ?? []

    for (const msg of msgs) {
      if (msg.type !== 'text' && msg.type !== 'image') continue
      const to: string = msg.from
      const fromName = contacts.find(c => c.wa_id === to)?.profile?.name
      if (msg.type === 'text') {
        const bindReply = await tryEmployeeBind(userId, platform, to, msg.text?.body ?? '', fromName)
        if (bindReply) {
          if (token && phoneId) await replyWhatsApp(to, bindReply, phoneId, token)
          continue
        }
      }
      const { history, gapNote } = await loadHistory(userId, to)

      let text = msg.type === 'text' ? (msg.text?.body ?? '') : ''
      let imgBuf: Buffer | undefined; let imgMime: string | undefined
      if (msg.type === 'image' && msg.image?.id && token) {
        const img = await fetchWhatsAppImage(msg.image.id, token)
        if (img) { imgBuf = img.buffer; imgMime = img.mimeType }
        else text = '（客人傳送了一張圖片，但無法讀取）'
      }
      if (imgBuf && imgMime) saveInboundImage(userId, platform, to, knowledge.industry, imgBuf, imgMime, fromName, { id: msg.id })

      const reply = await replyToCustomer(userId, platform, to, knowledge, history, text, gapNote, fromName, imgBuf, imgMime, undefined, { id: msg.id })
      if (reply && token && phoneId && to) void recordSentRef(userId, platform, to, reply, await replyWhatsApp(to, reply, phoneId, token))
      await saveHistory(userId, to, withTurn(history, text || '【圖片】', reply))
    }
    return NextResponse.json({ ok: true })
  }

  // ── FB Messenger / Instagram Direct（Meta Send API，24h 客服窗口） ──────────
  // Messenger(object=page) 與 Instagram(object=instagram) 的 webhook 皆為 entry[].messaging[]
  if (platform === 'messenger' || platform === 'instagram') {
    const isIG      = platform === 'instagram'
    const creds     = await loadCredentials(userId, platform)
    const token     = (isIG ? creds.ig_access_token : creds.fb_page_access_token) ?? ''
    const appSecret = (isIG ? creds.ig_app_secret : creds.fb_app_secret) ?? ''
    const rawBody   = await req.text()

    // 有設定 App Secret 才驗簽（與 WhatsApp 共用 Meta X-Hub-Signature-256）
    if (appSecret) {
      const sigHeader = req.headers.get('x-hub-signature-256') ?? ''
      if (!sigHeader || !(await verifyMetaSignature(rawBody, sigHeader, appSecret))) {
        return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
      }
    }

    const body = JSON.parse(rawBody)
    for (const entry of (body?.entry ?? [])) {
      for (const evt of (entry?.messaging ?? [])) {
        const msg = evt?.message
        if (!msg || msg.is_echo) continue          // 略過 echo（粉專自己送出的）與非訊息事件
        const customerId: string = evt.sender?.id ?? ''
        if (!customerId) continue

        // 點擊「導流廣告」（Click-to-Messenger／Click-to-Instagram）開啟的對話，Meta 會在事件
        // 或訊息上附帶 referral.source === 'ADS'；有此標記才視為廣告名單寫入潛在客戶名單，
        // 一般自然私訊不會有這個欄位，不會被誤收。
        const referral = (msg?.referral ?? evt?.referral) as { source?: string } | undefined
        if (referral?.source === 'ADS') {
          await upsertProspectOrgs(getServiceClient(), userId, [{
            name: `${isIG ? 'Instagram' : 'Messenger'} 廣告名單 ${customerId.slice(-6)}`,
            externalId: `${platform}:${customerId}`,
            leadSource: isIG ? 'instagram_ad' : 'messenger_ad',
          }]).catch(err => console.error('[cs-webhook] messenger ad referral → prospect_orgs', err))
        }

        const { history, gapNote } = await loadHistory(userId, customerId)

        // 目前僅處理文字；純附件（圖片/貼圖）先以佔位讓 AI 得體回應
        const text: string = (msg.text as string)
          || (Array.isArray(msg.attachments) && msg.attachments.length ? '（客人傳送了一則附件／圖片）' : '')
        if (!text) continue

        const reply = await replyToCustomer(userId, platform, customerId, knowledge, history, text, gapNote, undefined, undefined, undefined, undefined, msg.mid ? { id: String(msg.mid) } : undefined)
        if (reply && token) {
          const sent = isIG ? await replyInstagram(customerId, reply, token) : await replyMessenger(customerId, reply, token)
          void recordSentRef(userId, platform, customerId, reply, sent)
        }
        await saveHistory(userId, customerId, withTurn(history, text, reply))
      }
    }
    return NextResponse.json({ ok: true })
  }

  // ── Telegram ──────────────────────────────────────────────────────────────
  if (platform === 'telegram') {
    const creds         = await loadCredentials(userId, 'telegram')
    const botToken      = creds.telegram_bot_token ?? ''
    const adminChatId   = creds.telegram_admin_chat_id ?? ''
    const webhookSecret = creds.telegram_webhook_secret ?? ''

    // Verify Telegram secret token only when configured (set via setWebhook secret_token).
    // Without this, anyone knowing the URL + adminChatId could impersonate the admin.
    if (webhookSecret && req.headers.get('x-telegram-bot-api-secret-token') !== webhookSecret) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body          = await req.json()

    // ── Agent 框架核准（callback_data = 'agent_approval:<uuid>:action'）─────────
    // Agent 通知走 profiles.telegram_bot_token 那支 Bot；若該 Bot 的 webhook 指到這裡（客服端點），
    // 按鈕與「修改意見」文字都要在這裡處理，否則會被當成客服訊息而沒有任何作用。
    {
      const agentSupabase = getServiceClient()
      const { data: prof } = await agentSupabase.from('profiles').select('telegram_bot_token').eq('id', userId).maybeSingle()
      const agentBotToken = (prof?.telegram_bot_token as string | null) || botToken
      const cqAgent = body?.callback_query
      const agentCb = typeof cqAgent?.data === 'string' ? parseApprovalCallback(cqAgent.data) : null
      if (agentCb) {
        const chatId = String(cqAgent.message?.chat?.id ?? '')
        // 只處理屬於此 userId、且發到同一個聊天室的核准，避免他人偽造 callback
        const { data: appr } = await agentSupabase.from('agent_approvals')
          .select('id, user_id, channel_thread_id').eq('id', agentCb.approvalId).maybeSingle()
        const owned = !!appr && appr.user_id === userId && (!appr.channel_thread_id || String(appr.channel_thread_id) === chatId)
        let replyText: string
        if (!owned) {
          replyText = '⚠️ 找不到此核准請求'
        } else if (agentCb.outcome === 'feedback') {
          await agentSupabase.from('agent_approvals').update({ status: 'awaiting_feedback' })
            .eq('id', agentCb.approvalId).in('status', ['pending', 'awaiting_feedback'])
          replyText = '📝 請輸入您給 Agent 的修改意見：'
        } else {
          const result = await resumeRunAfterApproval(agentCb.approvalId, agentCb.outcome)
          replyText = result.ok
            ? (agentCb.outcome === 'approved' ? '✅ 已核准，Agent 將繼續執行。' : '❌ 已拒絕，Agent 將停止此動作。')
            : `⚠️ ${result.error ?? '處理失敗'}`
        }
        if (agentBotToken) {
          await fetch(`https://api.telegram.org/bot${agentBotToken}/answerCallbackQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ callback_query_id: cqAgent.id, text: replyText.slice(0, 180) }),
          }).catch(() => {})
          await replyTelegram(chatId, replyText, agentBotToken)
        }
        return NextResponse.json({ ok: true })
      }

      // 按了「✏️ 修改意見」後的下一則文字 → 當作 Agent 修改意見
      const agentMsg = body?.message
      if (agentMsg?.text && !String(agentMsg.text).startsWith('/')) {
        const chatId = String(agentMsg.chat?.id ?? '')
        const { data: awaiting } = await agentSupabase.from('agent_approvals')
          .select('id').eq('user_id', userId).eq('channel', 'telegram').eq('channel_thread_id', chatId)
          .eq('status', 'awaiting_feedback').order('requested_at', { ascending: false }).limit(1).maybeSingle()
        if (awaiting) {
          const result = await resumeRunAfterApproval(awaiting.id, 'feedback', String(agentMsg.text))
          if (agentBotToken) {
            await replyTelegram(chatId, result.ok ? `🔄 已收到您的意見：「${agentMsg.text}」\n\nAgent 將依此繼續執行。` : `⚠️ ${result.error ?? '處理失敗'}`, agentBotToken)
          }
          return NextResponse.json({ ok: true })
        }
      }
    }

    // ── Pipeline approval: inline button callback_query ────────────────────
    const cq = body?.callback_query
    if (cq && botToken) {
      const chatId  = String(cq.message?.chat?.id ?? '')
      const cqId    = cq.id as string
      const cqData  = cq.data as string
      const msgId   = cq.message?.message_id as number | undefined

      const ackText = cqData === 'approve' ? '✅ 已核准！' : cqData === 'reject' ? '❌ 已拒絕' : '請輸入修改意見'
      await fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callback_query_id: cqId, text: ackText }),
      }).catch(() => {})

      const supabase = getServiceClient()
      const q = supabase
        .from('telegram_approvals')
        .select('id, status')
        .eq('chat_id', chatId)
        .in('status', ['pending', 'awaiting_feedback'])
        .order('created_at', { ascending: false })
        .limit(1)
      if (msgId) q.eq('message_id', msgId)
      const { data: approvals } = await q
      const approval = approvals?.[0]

      if (approval) {
        if (cqData === 'approve') {
          await supabase.from('telegram_approvals').update({ status: 'approved' }).eq('id', approval.id)
        } else if (cqData === 'reject') {
          await supabase.from('telegram_approvals').update({ status: 'rejected' }).eq('id', approval.id)
        } else if (cqData === 'modify') {
          await supabase.from('telegram_approvals').update({ status: 'awaiting_feedback' }).eq('id', approval.id)
          await replyTelegram(chatId, '📝 請輸入您的修改意見：', botToken)
        }
      }
      return NextResponse.json({ ok: true })
    }

    // ── Pipeline approval: text feedback (after tapping ✏️ modify) ─────────
    const message      = body?.message ?? body?.edited_message
    if (message?.text && botToken) {
      const chatId: string | number = message.chat?.id
      const text: string = message.text
      const supabase = getServiceClient()
      const { data: awaitingApprovals } = await supabase
        .from('telegram_approvals')
        .select('id')
        .eq('chat_id', String(chatId))
        .eq('status', 'awaiting_feedback')
        .order('created_at', { ascending: false })
        .limit(1)
      if (awaitingApprovals?.[0]) {
        await supabase.from('telegram_approvals')
          .update({ status: 'feedback', feedback: text })
          .eq('id', awaitingApprovals[0].id)
        await replyTelegram(chatId, `🔄 已收到修改意見！\n\n「${text}」\n\nAI 將依此重新生成，請返回 AI GATE 繼續流程。`, botToken)
        return NextResponse.json({ ok: true })
      }
    }

    if (message?.text && botToken) {
      const chatId: string | number = message.chat?.id
      const text: string            = message.text
      const senderName = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ') || '客戶'
      const isAdmin = adminChatId && String(chatId) === String(adminChatId)

      // 員工通訊綁定碼（含 /start NV123456 深層連結）
      const bindReply = chatId ? await tryEmployeeBind(userId, 'telegram', String(chatId), text, message.chat?.title || senderName) : null
      if (bindReply) {
        await replyTelegram(chatId, bindReply, botToken)
        return NextResponse.json({ ok: true })
      }

      // ── Admin replying to a forwarded customer message ──────────────────
      if (isAdmin && message.reply_to_message?.text) {
        // Extract customer chat ID embedded in the forwarded message
        const match = message.reply_to_message.text.match(/🆔 ChatID: (-?\d+)/)
        if (match) {
          const customerChatId = match[1]
          await replyTelegram(customerChatId, text, botToken)
        }
        return NextResponse.json({ ok: true })
      }

      // ── Regular customer message (text or photo) ───────────────────────
      const hasPhoto = Array.isArray(message?.photo) && message.photo.length > 0
      if (chatId && (text || hasPhoto) && !text.startsWith('/') && !isAdmin) {
        const customerId = String(chatId)
        const { history, gapNote } = await loadHistory(userId, customerId)
        const fromName = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ') || undefined

        let imgBuf: Buffer | undefined; let imgMime: string | undefined
        if (hasPhoto && botToken) {
          // Pick the largest photo (last in array)
          const photo = message.photo[message.photo.length - 1]
          const img = await fetchTelegramImage(photo.file_id, botToken)
          if (img) { imgBuf = img.buffer; imgMime = img.mimeType }
        }
        const tgRef: MsgRef | undefined = message.message_id ? { id: String(message.message_id) } : undefined
        if (imgBuf && imgMime) saveInboundImage(userId, 'telegram', customerId, knowledge.industry, imgBuf, imgMime, fromName, tgRef)

        // 1. AI auto-reply to customer
        const clientLocale = message.from?.language_code || undefined
        const reply = await replyToCustomer(userId, 'telegram', customerId, knowledge, history, text, gapNote, fromName, imgBuf, imgMime, clientLocale, tgRef)
        if (reply) void recordSentRef(userId, 'telegram', customerId, reply, await replyTelegram(chatId, reply, botToken))
        await saveHistory(userId, customerId, withTurn(history, text || '【圖片】', reply))

        // 2. Forward to admin if configured
        if (adminChatId) {
          const displayText = hasPhoto ? `【圖片】${text ? ` + ${text}` : ''}` : text
          const forwardMsg =
            `💬 客戶訊息\n` +
            `👤 ${senderName}\n` +
            `🆔 ChatID: ${chatId}\n\n` +
            `「${displayText}」\n\n` +
            `🤖 AI 已回覆：\n${reply}\n\n` +
            `─────────────\n` +
            `↩️ 直接回覆此訊息可代替 AI 回覆客戶`
          await replyTelegram(adminChatId, forwardMsg, botToken)
        }
      }
    }
    return NextResponse.json({ ok: true })
  }

  // ── Zalo / Zalo OA ───────────────────────────────────────────────────────
  if (platform === 'zalo' || platform === 'zalo-oa') {
    const creds   = await loadCredentials(userId, platform)
    const oaToken = creds.zalo_oa_access_token ?? ''
    const body    = await req.json()
    const event   = body?.event_name ?? ''
    // 客人剛加 OA 好友（例如點了 Zalo「加好友廣告」）：還沒傳訊息也要先進收件匣與潛在客戶名單。
    // 比照 LINE follow 事件的修法；Zalo webhook 本身不會標示是否來自廣告，故所有新好友一律視為潛在客戶。
    if (event === 'follow') {
      const followerId: string = body?.sender?.id ?? ''
      if (followerId) {
        const sb = getServiceClient()
        const now = new Date().toISOString()
        const { data: existing } = await sb.from('cs_customers').select('id')
          .eq('user_id', userId).eq('platform', platform).eq('from_id', followerId).eq('industry', knowledge.industry).maybeSingle()
        if (existing) {
          await sb.from('cs_customers').update({ last_message_at: now, updated_at: now }).eq('id', existing.id)
        } else {
          await sb.from('cs_customers').insert({
            user_id: userId, platform, from_id: followerId, industry: knowledge.industry,
            stage: 'new', message_count: 0, last_message_at: now, updated_at: now,
          })
        }
        await upsertProspectOrgs(sb, userId, [{
          name: `Zalo 好友 ${followerId.slice(-6)}`,
          externalId: `zalo:${followerId}`,
          leadSource: 'zalo_follow',
        }]).catch(err => console.error('[cs-webhook] zalo follow → prospect_orgs', err))
      }
      return NextResponse.json({ ok: true })
    }
    if (event === 'user_send_text') {
      const text: string     = body?.message?.text ?? ''
      const senderId: string = body?.sender?.id ?? ''
      const bindReply = text && senderId ? await tryEmployeeBind(userId, platform, senderId, text) : null
      if (bindReply) {
        if (oaToken) {
          await fetch('https://openapi.zalo.me/v2.0/oa/message', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', access_token: oaToken },
            body: JSON.stringify({ recipient: { user_id: senderId }, message: { text: bindReply } }),
          })
        }
      } else if (text && senderId) {
        const { history, gapNote } = await loadHistory(userId, senderId)
        const reply = await replyToCustomer(userId, platform, senderId, knowledge, history, text, gapNote, undefined)
        if (reply && oaToken) {
          await fetch('https://openapi.zalo.me/v2.0/oa/message', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', access_token: oaToken },
            body: JSON.stringify({ recipient: { user_id: senderId }, message: { text: reply } }),
          })
        }
        await saveHistory(userId, senderId, withTurn(history, text, reply))
      }
    }
    return NextResponse.json({ ok: true })
  }

  // ── WeChat ────────────────────────────────────────────────────────────────
  if (platform === 'wechat') {
    const wechatToken = (await loadCredentials(userId, 'wechat')).wechat_token ?? ''
    if (wechatToken) {
      const { searchParams } = new URL(req.url)
      const ok = await verifyWeChatSignature(
        wechatToken,
        searchParams.get('signature') ?? '',
        searchParams.get('timestamp') ?? '',
        searchParams.get('nonce') ?? ''
      )
      if (!ok) return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
    }
    const rawBody = await req.text()
    const msgMatch  = rawBody.match(/<Content><!\[CDATA\[(.*?)\]\]><\/Content>/)
    const fromMatch = rawBody.match(/<FromUserName><!\[CDATA\[(.*?)\]\]><\/FromUserName>/)
    const toMatch   = rawBody.match(/<ToUserName><!\[CDATA\[(.*?)\]\]><\/ToUserName>/)

    const text = msgMatch?.[1] ?? ''
    const from = fromMatch?.[1] ?? ''
    const to   = toMatch?.[1] ?? ''

    if (text && from && to) {
      const { history, gapNote } = await loadHistory(userId, from)
      const reply = await replyToCustomer(userId, 'wechat', from, knowledge, history, text, gapNote, undefined)
      await saveHistory(userId, from, withTurn(history, text, reply))
      if (!reply) return new NextResponse('success')  // human handling → no passive reply
      const safeReply = reply.replace(/]]>/g, ']]&gt;')  // prevent CDATA breakout
      const xmlReply = `<xml>
<ToUserName><![CDATA[${from}]]></ToUserName>
<FromUserName><![CDATA[${to}]]></FromUserName>
<CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime>
<MsgType><![CDATA[text]]></MsgType>
<Content><![CDATA[${safeReply}]]></Content>
</xml>`
      return new NextResponse(xmlReply, { headers: { 'Content-Type': 'text/xml' } })
    }
    return new NextResponse('success')
  }

  // ── WhatsApp Personal (Baileys Bridge) ───────────────────────────────────
  if (platform === 'whatsapp-personal' || platform === 'whatsapp_personal') {
    // Inbound comes from our own Baileys Bridge — require the shared API key when configured
    const bridgeKey = process.env.WHATSAPP_BRIDGE_API_KEY ?? ''
    if (bridgeKey && req.headers.get('x-api-key') !== bridgeKey) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const body       = await req.json()
    const text: string = body?.text ?? ''
    const fromJid: string = body?.fromJid ?? (body?.from ? `${body.from}@s.whatsapp.net` : '')

    const bindReply = text && fromJid ? await tryEmployeeBind(userId, platform, fromJid, text, body?.pushName || undefined) : null
    if (bindReply) {
      const bridgeUrl = process.env.WHATSAPP_BRIDGE_URL?.replace(/\/$/, '')
      if (bridgeUrl && bridgeKey) {
        await fetch(`${bridgeUrl}/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeKey },
          body: JSON.stringify({ userId, to: fromJid, text: bindReply }),
        }).catch(() => {})
      }
    } else if (text && fromJid) {
      const { history, gapNote } = await loadHistory(userId, fromJid)
      const reply = await replyToCustomer(userId, platform, fromJid, knowledge, history, text, gapNote, body?.pushName || undefined)

      // Reply via Bridge
      const bridgeUrl = process.env.WHATSAPP_BRIDGE_URL?.replace(/\/$/, '')
      const bridgeKey = process.env.WHATSAPP_BRIDGE_API_KEY ?? ''
      if (reply && bridgeUrl && bridgeKey) {
        await fetch(`${bridgeUrl}/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeKey },
          body: JSON.stringify({ userId, to: fromJid, text: reply }),
        }).catch(() => {})
      }
      await saveHistory(userId, fromJid, withTurn(history, text, reply))
    }
    return NextResponse.json({ ok: true })
  }

  // ── LinkedIn ──────────────────────────────────────────────────────────────
  if (platform === 'linkedin') {
    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: `不支援的平台: ${platform}` }, { status: 400 })
}

// GET: webhook verification (WhatsApp / LINE require GET verification)
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ platform: string; userId: string }> }
) {
  const { platform, userId } = await params
  const { searchParams } = new URL(req.url)

  // WhatsApp verification
  if (platform === 'whatsapp' || platform === 'whatsapp-biz') {
    const creds       = await loadCredentials(userId, platform)
    const mode        = searchParams.get('hub.mode')
    const token       = searchParams.get('hub.verify_token')
    const challenge   = searchParams.get('hub.challenge')
    const verifyToken = creds.whatsapp_verify_token ?? ''
    if (mode === 'subscribe' && token === verifyToken) {
      return new NextResponse(challenge ?? '', { status: 200 })
    }
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  // FB Messenger / Instagram verification（Meta hub challenge）
  if (platform === 'messenger' || platform === 'instagram') {
    const creds       = await loadCredentials(userId, platform)
    const mode        = searchParams.get('hub.mode')
    const token       = searchParams.get('hub.verify_token')
    const challenge   = searchParams.get('hub.challenge')
    const verifyToken = (platform === 'instagram' ? creds.ig_verify_token : creds.fb_verify_token) ?? ''
    if (mode === 'subscribe' && verifyToken && token === verifyToken) {
      return new NextResponse(challenge ?? '', { status: 200 })
    }
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  // Zalo OA verification
  if (platform === 'zalo' || platform === 'zalo-oa') {
    return NextResponse.json({ ok: true })
  }

  // WeChat server verification (echo back echostr after validating signature)
  if (platform === 'wechat') {
    const wechatToken = (await loadCredentials(userId, 'wechat')).wechat_token ?? ''
    const echostr = searchParams.get('echostr') ?? ''
    const ok = !wechatToken || await verifyWeChatSignature(
      wechatToken,
      searchParams.get('signature') ?? '',
      searchParams.get('timestamp') ?? '',
      searchParams.get('nonce') ?? ''
    )
    if (ok) return new NextResponse(echostr, { status: 200 })
    return NextResponse.json({ error: 'Invalid signature' }, { status: 403 })
  }

  return NextResponse.json({ ok: true, platform, userId, status: 'webhook active' })
}
