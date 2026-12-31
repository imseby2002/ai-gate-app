/**
 * 客服統一收件匣 —— agent 從網頁主動推訊給客戶（推回原平台）。
 *
 * 與 webhook 內的「被動回覆」不同：agent 回覆是延遲的，
 * LINE reply token 早已失效，因此一律使用各平台的「主動推播 / push」API。
 *
 * 平台憑證由 loadChannelCredentials 取得：優先用公司「官方帳號」中指定給此模組的帳號，否則退回舊設定。
 */
import { loadChannelCredentials } from '@/lib/channels/resolve'
import type { ChannelModuleId } from '@/lib/channels/platforms'
import { LINE_QUOTA_ERROR } from '@/lib/cs/line-quota'
import { parseSentRef, type SentRef } from '@/lib/cs/sent-refs'
import { createAdminClient } from '@/lib/supabase/admin'

// OTA 後台平台（Booking / Agoda / Trip）：沒有主動推播 API，一律改排入連接器出站佇列，
// 由連接器在使用者已登入的後台分頁重放送出（見 /api/connector/cs/outbox 與瀏覽器連接器）。
export const OTA_PLATFORMS = ['booking_com', 'agoda', 'trip_com']
export const isOtaPlatform = (p: string) => OTA_PLATFORMS.includes(p)
// 把一則房東回覆排入連接器出站佇列（to_send），回傳是否成功
async function enqueueOtaOutbound(userId: string, platform: string, reservationId: string, text: string, guestName?: string): Promise<SendResult> {
  const admin = createAdminClient()
  const messageId = `out:${platform}:${reservationId}:${Date.now()}`
  const { error } = await admin.from('connector_cs_messages').upsert({
    user_id: userId, platform, reservation_id: String(reservationId), message_id: messageId,
    guest_name: guestName ?? null, content: null, sender: 'HOST', msg_created_at: null,
    draft_reply: text, draft_provider: 'inbox', draft_status: 'to_send',
    send_error: null, sent_at: null, sent_message_id: null,
  }, { onConflict: 'user_id,message_id' })
  if (error) return { ok: false, error: error.message }
  return { ok: true, ref: { id: messageId } }
}

// 收件匣真人回覆寫進 AI 對話紀錄時加的標記：AI 依此知道這句是員工說的，內容優先於知識庫
export const HUMAN_AGENT_TAG = '【真人客服】'

export interface SendResult {
  ok: boolean
  error?: string
  /** 這則訊息在原平台的 id／LINE quoteToken（之後可被引用） */
  ref?: SentRef | null
}

/**
 * 把一則文字主動推給某平台上的客戶。
 * @param userId   民宿擁有者 id（憑證所屬）
 * @param platform 客戶來源平台（與 webhook 收訊時一致：line / whatsapp / telegram / zalo / whatsapp-personal …）
 * @param to       客戶在該平台的 id（cs_messages.from_id）
 * @param text     要送出的文字
 */
export interface SendOptions {
  /** LINE 專用：客戶傳訊後 ~1 分鐘內的 reply token；提供時優先用免費 Reply API，失敗才 fallback 到 Push。 */
  lineReplyToken?: string
  /** LINE 專用：自訂寄件人身分（名稱與頭像，例如真人客服或特定助理） */
  sender?: {
    name?: string
    iconUrl?: string
  }
  /** 發送的模組（決定用公司哪一組官方帳號）；未指定時預設客服 */
  module?: ChannelModuleId
  /** 引用回覆客人的某則訊息：LINE 用 quoteToken；WhatsApp／Telegram／Instagram 用原平台訊息 id */
  quote?: { platformMsgId?: string; quoteToken?: string }
}

export async function sendToCustomer(
  userId: string,
  platform: string,
  to: string,
  text: string,
  opts: SendOptions = {},
): Promise<SendResult & { channel?: 'reply' | 'push' }> {
  if (!text.trim()) return { ok: false, error: '訊息不可為空' }
  if (!to) return { ok: false, error: '缺少收件人 id' }
  // ── OTA 後台：排入連接器出站佇列，由連接器重放送出（非即時）──
  if (isOtaPlatform(platform)) return enqueueOtaOutbound(userId, platform, to, text, opts.sender?.name)
  const loadCredentials = (u: string, p: string) => loadChannelCredentials(u, p, opts.module ?? 'cs')

  try {
    // ── LINE：1 分鐘內優先用免費 Reply API（reply token），逾時 / 失敗 fallback Push ──
    if (platform === 'line' || platform === 'line-oa') {
      const token = (await loadCredentials(userId, platform)).line_channel_access_token ?? ''
      if (!token) return { ok: false, error: '尚未設定 LINE Channel Access Token' }

      const lineMsg: Record<string, unknown> = { type: 'text', text }
      if (opts.quote?.quoteToken) lineMsg.quoteToken = opts.quote.quoteToken
      if (opts.sender?.name || opts.sender?.iconUrl) {
        lineMsg.sender = {
          ...(opts.sender.name ? { name: opts.sender.name.slice(0, 20) } : {}),
          ...(opts.sender.iconUrl ? { iconUrl: opts.sender.iconUrl } : {}),
        }
      }

      // 先試免費 Reply API（reply token 一次性，可能已過期/被用過 → 失敗就轉 Push）
      if (opts.lineReplyToken) {
        const r = await fetch('https://api.line.me/v2/bot/message/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ replyToken: opts.lineReplyToken, messages: [lineMsg] }),
        })
        if (r.ok) return { ok: true, channel: 'reply', ref: parseSentRef('line', await r.json().catch(() => null)) }
        // 非 ok（token 失效）→ 落入下方 Push
      }

      const res = await fetch('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to, messages: [lineMsg] }),
      })
      if (!res.ok) {
        // 429 有兩種：每月訊息額度用完（"You have reached your monthly limit."）或呼叫頻率過高；額度用完要明確告知
        const body = await res.json().catch(() => ({})) as { message?: string }
        if (res.status === 429 && /monthly limit/i.test(body.message ?? '')) return { ok: false, error: LINE_QUOTA_ERROR }
        return { ok: false, error: `LINE 推播失敗（${res.status}${body.message ? `：${body.message}` : ''}）` }
      }
      return { ok: true, channel: 'push', ref: parseSentRef('line', await res.json().catch(() => null)) }
    }

    // ── WhatsApp Cloud / Business（24 小時客服窗口內可主動送） ─────────────
    if (platform === 'whatsapp' || platform === 'whatsapp-biz') {
      const creds = await loadCredentials(userId, platform)
      const phoneId = creds.whatsapp_phone_number_id ?? ''
      const token = creds.whatsapp_access_token ?? ''
      if (!phoneId || !token) return { ok: false, error: '尚未設定 WhatsApp 憑證' }
      const res = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          messaging_product: 'whatsapp', to, type: 'text', text: { body: text },
          ...(opts.quote?.platformMsgId ? { context: { message_id: opts.quote.platformMsgId } } : {}),
        }),
      })
      if (!res.ok) {
        const j = await res.json().catch(() => null)
        const msg = j?.error?.message
        return { ok: false, error: msg ? `WhatsApp：${msg}` : `WhatsApp 送訊失敗（${res.status}）` }
      }
      return { ok: true, ref: parseSentRef(platform, await res.json().catch(() => null)) }
    }

    // ── FB Messenger / Instagram Direct（Meta Send API，須在 24 小時客服窗口內） ──
    if (platform === 'messenger' || platform === 'instagram') {
      const isIG = platform === 'instagram'
      const label = isIG ? 'Instagram' : 'Messenger'
      const token = (isIG
        ? (await loadCredentials(userId, platform)).ig_access_token
        : (await loadCredentials(userId, platform)).fb_page_access_token) ?? ''
      if (!token) return { ok: false, error: `尚未設定 ${label} 憑證` }
      // 引用回覆：reply_to 與 recipient/message 同層（Messenger、Instagram 官方文件皆同）
      const replyTo = opts.quote?.platformMsgId ? { reply_to: { mid: opts.quote.platformMsgId } } : {}
      const payload = isIG
        ? { recipient: { id: to }, message: { text }, ...replyTo }
        : { recipient: { id: to }, messaging_type: 'RESPONSE', message: { text }, ...replyTo }
      const res = await fetch('https://graph.facebook.com/v19.0/me/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        const j = await res.json().catch(() => null)
        const msg = j?.error?.message
        return { ok: false, error: msg ? `${label}：${msg}` : `${label} 送訊失敗（${res.status}）` }
      }
      return { ok: true, ref: parseSentRef(platform, await res.json().catch(() => null)) }
    }

    // ── Telegram ──────────────────────────────────────────────────────────
    if (platform === 'telegram') {
      const botToken = (await loadCredentials(userId, 'telegram')).telegram_bot_token ?? ''
      if (!botToken) return { ok: false, error: '尚未設定 Telegram Bot Token' }
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: to, text,
          ...(opts.quote?.platformMsgId ? { reply_parameters: { message_id: Number(opts.quote.platformMsgId), allow_sending_without_reply: true } } : {}),
        }),
      })
      if (!res.ok) return { ok: false, error: `Telegram 送訊失敗（${res.status}）` }
      return { ok: true, ref: parseSentRef(platform, await res.json().catch(() => null)) }
    }

    // ── Zalo OA ─────────────────────────────────────────────────────────────
    if (platform === 'zalo' || platform === 'zalo-oa') {
      const oaToken = (await loadCredentials(userId, platform)).zalo_oa_access_token ?? ''
      if (!oaToken) return { ok: false, error: '尚未設定 Zalo OA Token' }
      const res = await fetch('https://openapi.zalo.me/v2.0/oa/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', access_token: oaToken },
        body: JSON.stringify({ recipient: { user_id: to }, message: { text } }),
      })
      if (!res.ok) return { ok: false, error: `Zalo 送訊失敗（${res.status}）` }
      return { ok: true }
    }

    // ── WhatsApp Personal（自建 Baileys Bridge） ─────────────────────────────
    if (platform === 'whatsapp-personal' || platform === 'whatsapp_personal') {
      const bridgeUrl = process.env.WHATSAPP_BRIDGE_URL?.replace(/\/$/, '')
      const bridgeKey = process.env.WHATSAPP_BRIDGE_API_KEY ?? ''
      if (!bridgeUrl || !bridgeKey) return { ok: false, error: '尚未設定 WhatsApp Bridge' }
      const res = await fetch(`${bridgeUrl}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeKey },
        body: JSON.stringify({ userId, to, text }),
      })
      if (!res.ok) return { ok: false, error: `WhatsApp Bridge 送訊失敗（${res.status}）` }
      return { ok: true }
    }

    // ── WeChat：公眾號僅能被動回覆，無法主動推播任意文字 ─────────────────────
    if (platform === 'wechat') {
      return { ok: false, error: '微信公眾號不支援主動推播，僅能在客戶訊息後 48 小時內由系統被動回覆' }
    }

    return { ok: false, error: `不支援主動推播的平台：${platform}` }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : '送訊發生未知錯誤' }
  }
}

/**
 * 把一張圖片主動推給客戶。imageUrl 必須是平台伺服器抓得到的 https 網址（例如 Supabase 簽名網址）。
 */
export async function sendImageToCustomer(
  userId: string,
  platform: string,
  to: string,
  imageUrl: string,
  opts: SendOptions = {},
): Promise<SendResult> {
  if (!to) return { ok: false, error: '缺少收件人 id' }
  if (isOtaPlatform(platform)) return { ok: false, error: 'OTA 後台目前僅支援文字回覆，暫不支援傳圖' }
  const loadCredentials = (u: string, p: string) => loadChannelCredentials(u, p, opts.module ?? 'cs')
  try {
    if (platform === 'line' || platform === 'line-oa') {
      const token = (await loadCredentials(userId, platform)).line_channel_access_token ?? ''
      if (!token) return { ok: false, error: '尚未設定 LINE Channel Access Token' }
      const lineMsg: Record<string, unknown> = { type: 'image', originalContentUrl: imageUrl, previewImageUrl: imageUrl }
      if (opts.sender?.name || opts.sender?.iconUrl) {
        lineMsg.sender = {
          ...(opts.sender.name ? { name: opts.sender.name.slice(0, 20) } : {}),
          ...(opts.sender.iconUrl ? { iconUrl: opts.sender.iconUrl } : {}),
        }
      }
      if (opts.lineReplyToken) {
        const r = await fetch('https://api.line.me/v2/bot/message/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ replyToken: opts.lineReplyToken, messages: [lineMsg] }),
        })
        if (r.ok) return { ok: true }
      }
      const res = await fetch('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to, messages: [lineMsg] }),
      })
      if (res.ok) return { ok: true }
      const body = await res.json().catch(() => ({})) as { message?: string }
      if (res.status === 429 && /monthly limit/i.test(body.message ?? '')) return { ok: false, error: LINE_QUOTA_ERROR }
      return { ok: false, error: `LINE 傳圖失敗（${res.status}${body.message ? `：${body.message}` : ''}）` }
    }
    if (platform === 'whatsapp' || platform === 'whatsapp-biz') {
      const creds = await loadCredentials(userId, platform)
      const phoneId = creds.whatsapp_phone_number_id ?? ''
      const token = creds.whatsapp_access_token ?? ''
      if (!phoneId || !token) return { ok: false, error: '尚未設定 WhatsApp 憑證' }
      const res = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'image', image: { link: imageUrl } }),
      })
      return res.ok ? { ok: true } : { ok: false, error: `WhatsApp 傳圖失敗（${res.status}）` }
    }
    if (platform === 'messenger' || platform === 'instagram') {
      const isIG = platform === 'instagram'
      const creds = await loadCredentials(userId, platform)
      const token = (isIG ? creds.ig_access_token : creds.fb_page_access_token) ?? ''
      if (!token) return { ok: false, error: `尚未設定 ${isIG ? 'Instagram' : 'Messenger'} 憑證` }
      const res = await fetch('https://graph.facebook.com/v19.0/me/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          recipient: { id: to },
          ...(isIG ? {} : { messaging_type: 'RESPONSE' }),
          message: { attachment: { type: 'image', payload: { url: imageUrl, is_reusable: false } } },
        }),
      })
      return res.ok ? { ok: true } : { ok: false, error: `${isIG ? 'Instagram' : 'Messenger'} 傳圖失敗（${res.status}）` }
    }
    if (platform === 'telegram') {
      const botToken = (await loadCredentials(userId, 'telegram')).telegram_bot_token ?? ''
      if (!botToken) return { ok: false, error: '尚未設定 Telegram Bot Token' }
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: to, photo: imageUrl }),
      })
      return res.ok ? { ok: true } : { ok: false, error: `Telegram 傳圖失敗（${res.status}）` }
    }
    return { ok: false, error: `此平台目前不支援從收件匣傳圖片：${platform}` }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : '傳圖發生未知錯誤' }
  }
}
