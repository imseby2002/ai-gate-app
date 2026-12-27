/**
 * TRAIWAN PMS 擷取 → Supabase bookings（含第三方通路訂單，供客服看完整資料）
 * 執行：npm run traiwan
 *
 * 資料來源（登入後同一 session 直接打內部端點，不靠畫面解析）：
 *   1) 日曆已售清單 XML：POST .../calendar_reservation/butler_side/ajax/get_room_sold_list.php  (date)
 *      → 每間 room_reservation：order(內部訂單id)、room_type、person(name/phone)、source、room_price、payment、status
 *      逐日掃描一段範圍，同一 order 出現的日期 min=入住、max+1=退房。
 *   2) 訂單詳情頁：POST .../order/show_order/index.php  (order=內部id)
 *      → 通路訂單編號(對帳用)、入住人數、特殊需求、備註。
 *
 * 必要環境變數（GitHub Actions Secrets）：
 *   TRAIWAN_USERNAME, TRAIWAN_PASSWORD, GMAIL_IMAP_USER, GMAIL_APP_PASSWORD
 *   NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TRAIWAN_USER_ID
 * 選用：
 *   TRAIWAN_DAYS_AHEAD（預設 150）掃描未來天數
 */

import { chromium, Page, BrowserContext } from 'playwright'
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { createClient } from '@supabase/supabase-js'
import * as fs from 'fs'
import * as path from 'path'
import { mapTraiwanPlatform, upsertTraiwanBookings, type TraiwanRecord } from '../../src/lib/booking/traiwan-ingest'
import { computeOccupiedNights, computeOwnerBlockNights, addDays as addDaysTW } from '../../src/lib/booking/traiwan-sync'

// ─── 設定 ───────────────────────────────────────────────────────────────────

const BASE = 'https://pms.traiwan.com/place/accommodation/butler'
const LOGIN_URL = `${BASE}/account/login.php`
const CALENDAR_URL = `${BASE}/reservation/calendar_reservation/butler_side/index.php`
const SOLD_LIST_URL = `${BASE}/reservation/calendar_reservation/butler_side/ajax/get_room_sold_list.php`
const SHOW_ORDER_URL = `${BASE}/order/show_order/index.php`
const ROOM_MGT_URL = `${BASE}/reservation/room_management/index.php`
const ROOMS_INFO_URL = 'https://pms.traiwan.com/library/jquery/mobile/mobile_room_mgt_table/ajax/get_rooms_info.php'
const ROOM_ACTION_URL = 'https://pms.traiwan.com/library/jquery/mobile/mobile_room_action_panel/ajax/room_action.php'
const SCREENSHOT_DIR = path.join(process.cwd(), 'tmp', 'traiwan-screenshots')

const TZ = 'Asia/Taipei'
const TODAY = new Date().toLocaleDateString('sv-SE', { timeZone: TZ })
const DAYS_AHEAD = parseInt(process.env.TRAIWAN_DAYS_AHEAD || '150', 10)

// ─── 工具 ────────────────────────────────────────────────────────────────────

async function screenshot(page: Page, name: string) {
  try {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${Date.now()}-${name}.png`), fullPage: true })
  } catch { /* ignore */ }
}
async function dumpHtml(name: string, html: string) {
  try {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
    fs.writeFileSync(path.join(SCREENSHOT_DIR, `${Date.now()}-${name}.html`), html, 'utf-8')
    console.log(`📄 HTML：${name}`)
  } catch { /* ignore */ }
}
function addDays(ymd: string, n: number): string {
  const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
// 極簡 XML 取值（結構扁平、標籤明確，不另裝套件）
function tag(xml: string, name: string): string {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i'))
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : ''
}
function stripTags(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
             .replace(/<style[\s\S]*?<\/style>/gi, ' ')
             .replace(/<[^>]+>/g, ' ')
             .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
             .replace(/\s+/g, ' ').trim()
}

// 平台對應、房型關鍵字、寫入 bookings 皆共用 src/lib/booking/traiwan-ingest

// ─── Gmail IMAP：等待驗證碼 ──────────────────────────────────────────────────

async function waitForVerificationCode(notBefore: Date, timeoutMs = 90_000): Promise<string> {
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true,
    auth: { user: process.env.GMAIL_IMAP_USER!, pass: process.env.GMAIL_APP_PASSWORD! },
    logger: false,
  })
  const deadline = Date.now() + timeoutMs
  console.log(`📧 等待 TRAIWAN 驗證碼（只接受 ${notBefore.toISOString()} 之後的信）…`)
  await new Promise(r => setTimeout(r, 10_000))
  await client.connect()
  try {
    while (Date.now() < deadline) {
      await client.mailboxOpen('INBOX')
      const since = new Date(); since.setHours(0, 0, 0, 0)
      const result = await client.search({ since, from: 'traiwan' }, { uid: true })
      const uids: number[] = result === false ? [] : result
      for (const uid of [...uids].reverse()) {
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true })
        if (!msg?.source) continue
        const parsed = await simpleParser(msg.source)
        const mailDate = parsed.date ?? new Date(0)
        if (mailDate < notBefore) continue
        const m = (parsed.text ?? '').match(/\b(\d{6})\b/)
        if (m) { console.log(`✅ 驗證碼：${m[1]}`); return m[1] }
      }
      await new Promise(r => setTimeout(r, 8000))
    }
  } finally {
    await client.logout()
  }
  throw new Error('❌ 90 秒內未收到驗證碼')
}

// ─── 資料結構 ────────────────────────────────────────────────────────────────

interface TraiwanBooking {
  traiwan_order: string          // 內部訂單 id
  channel_id: string             // 通路訂單編號（對帳用，可能空）
  room_name: string
  guest_name: string
  guest_phone: string
  source: string                 // 原始來源字串
  platform: string
  room_price: number | null
  num_guests: number | null
  special: string                // 特殊需求 / 備註
  check_in: string
  check_out: string
  paid: boolean                  // 是否已付清
}

// ─── 登入 ────────────────────────────────────────────────────────────────────

async function login(page: Page) {
  console.log('🔑 登入 TRAIWAN PMS…')
  // 用 domcontentloaded：TRAIWAN 有背景計時器/GA 持續發請求，networkidle 常 30 秒不閒置而逾時。
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 })
  await screenshot(page, '01-login')
  const accountInput = await page.waitForSelector(
    'input[name="account"], input[type="email"], #account, input[placeholder*="帳號"], input[placeholder*="Email"]',
    { timeout: 20_000 })
  await accountInput.fill(process.env.TRAIWAN_USERNAME!)
  await page.fill('input[name="password"], input[type="password"], #password', process.env.TRAIWAN_PASSWORD!)
  const loginTime = new Date()
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30_000 }),
    page.click('button[type="submit"], input[type="submit"], .btn-login'),
  ])
  await screenshot(page, '02-after-login')

  const content = await page.content()
  const url = page.url()
  const is2FA = url.includes('verify') || url.includes('otp') || url.includes('code') ||
    content.includes('驗證碼') || content.includes('OTP') ||
    await page.$('input[name="otp"], input[name="code"], input[name="verify_code"], input[maxlength="6"]') !== null
  if (is2FA) {
    console.log('🔐 2FA，讀取驗證碼…')
    const code = await waitForVerificationCode(loginTime)
    const codeInput = await page.$('input[name="otp"], input[name="code"], input[name="verify_code"], input[type="number"], input[maxlength="6"], input[placeholder="000000"]')
      ?? await page.$('input[type="text"]')
    if (!codeInput) throw new Error('找不到驗證碼輸入欄')
    await codeInput.click({ clickCount: 3 })
    await codeInput.fill(code)
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15_000 }),
      page.click('button[type="submit"], input[type="submit"], button:has-text("驗證")'),
    ])
    await screenshot(page, '03-after-2fa')
  }
}

// ─── 同 session fetch（在頁面環境內，自動帶 cookie）───────────────────────────

async function postInPage(page: Page, url: string, form: Record<string, string>): Promise<string> {
  return page.evaluate(async ({ url, form }) => {
    const body = Object.entries(form).map(([k, v]) =>
      encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&')
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
      body, credentials: 'include',
    })
    return await res.text()
  }, { url, form })
}

// 偵測目前民宿 place-id（與連接器 detectAccommodation 同邏輯：房間管理頁下拉值，或 cookie）
async function detectAccommodation(page: Page): Promise<string> {
  return page.evaluate(() => {
    const sel = document.querySelector('#accommodation_selector_accommodation_selector') as HTMLInputElement | null
    if (sel && sel.value) return sel.value
    const link = document.querySelector('a[href*="user=user-"]') as HTMLAnchorElement | null
    const butler = (link?.href.match(/user=(user-[0-9a-f]+)/) || [])[1] || ''
    if (butler) {
      const m = document.cookie.match(new RegExp('mobile_room_mgt_table_current_accommodation_' + butler + '=([^;]+)'))
      if (m) return decodeURIComponent(m[1])
    }
    return ''
  }).catch(() => '')
}

async function getInPage(page: Page, url: string): Promise<string> {
  return page.evaluate(async (url) => {
    const res = await fetch(url, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'include' })
    return await res.text()
  }, url)
}

// ─── session 重用：登入後的 cookie 存 Supabase，下次直接帶入，失效才重登 ────────
// 把每 2 小時一次的「必登入」降到「cookie 過期才登入」，大幅減少登入次數＝降低被鎖號風險。
function sessionKey(): string { return `traiwan:${process.env.TRAIWAN_USER_ID || 'default'}` }
function sessionAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return null
  return createClient(url, key, { auth: { persistSession: false } })
}
async function loadSavedState(): Promise<Record<string, unknown> | undefined> {
  const admin = sessionAdmin(); if (!admin) return undefined
  try {
    const { data } = await admin.from('automation_sessions').select('storage_state').eq('key', sessionKey()).maybeSingle()
    if (data?.storage_state) { console.log('♻ 載入已存 TRAIWAN session'); return data.storage_state as Record<string, unknown> }
  } catch (e) { console.log('⚠ 讀取 session 失敗：', String(e)) }
  return undefined
}
async function saveState(context: BrowserContext): Promise<void> {
  const admin = sessionAdmin(); if (!admin) return
  try {
    const state = await context.storageState()
    await admin.from('automation_sessions').upsert(
      { key: sessionKey(), storage_state: state, updated_at: new Date().toISOString() }, { onConflict: 'key' })
    console.log('💾 已更新 TRAIWAN session cookie')
  } catch (e) { console.log('⚠ 儲存 session 失敗：', String(e)) }
}
// 以同 session 打一支需登入的 API（已售清單）判斷 cookie 是否仍有效
async function sessionValid(page: Page): Promise<boolean> {
  try { const xml = await postInPage(page, SOLD_LIST_URL, { date: TODAY }); return /SUCCESS/i.test(xml) }
  catch { return false }
}

// ─── 擷取 ────────────────────────────────────────────────────────────────────

async function scrape(): Promise<{ records: TraiwanBooking[]; okDays: number; outDiag: OutDiag }> {
  const browser = await chromium.launch({
    headless: false,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'],
  })
  const savedState = await loadSavedState()
  const context = await browser.newContext({
    locale: 'zh-TW', timezoneId: TZ,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    ...(savedState ? { storageState: savedState as unknown as Awaited<ReturnType<BrowserContext['storageState']>> } : {}),
  })
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false })
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] })
    Object.defineProperty(navigator, 'languages', { get: () => ['zh-TW', 'zh', 'en-US', 'en'] })
  })
  const page = await context.newPage()

  try {
    // 先用帶入的 cookie 試探；有效就略過登入（省 reCAPTCHA＋Gmail 驗證碼），失效才完整登入
    await page.goto(CALENDAR_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
    let authed = savedState ? await sessionValid(page) : false
    if (authed) {
      console.log('♻ 既有 session 有效，略過登入')
    } else {
      await login(page)
      await page.goto(CALENDAR_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
      authed = await sessionValid(page)
    }
    if (authed) await saveState(context)   // 存/更新 cookie，延續 rolling session
    await page.waitForTimeout(1000)

    // 逐日掃描已售清單 → 以內部訂單 id 聚合
    type Acc = Omit<TraiwanBooking, 'check_in' | 'check_out' | 'channel_id' | 'num_guests' | 'special'> & { dates: Set<string> }
    const byOrder = new Map<string, Acc>()
    let okDays = 0

    for (let i = 0; i < DAYS_AHEAD; i++) {
      const date = addDays(TODAY, i)
      let xml = ''
      try { xml = await postInPage(page, SOLD_LIST_URL, { date }) } catch { continue }
      if (i === 0) await dumpHtml('sold-list-sample', xml)
      if (!/SUCCESS/i.test(tag(xml, 'result') || xml.slice(0, 200))) continue
      okDays++

      const blocks = xml.match(/<room_reservation>[\s\S]*?<\/room_reservation>/gi) ?? []
      for (const b of blocks) {
        if (tag(b, 'status') !== 'FINISH') continue      // 只收完成的訂單（FILLING/RESERVATION 跳過）
        const order = tag(b, 'order')
        if (!order) continue
        const roomName = tag(b.match(/<room_type>[\s\S]*?<\/room_type>/i)?.[0] ?? '', 'name')
        const person = b.match(/<person>[\s\S]*?<\/person>/i)?.[0] ?? ''
        const guest = tag(person, 'name')
        const phone = tag(person, 'phone')
        const source = tag(b, 'source')
        const priceStr = tag(b, 'room_price').replace(/[^\d.]/g, '')
        const payment = tag(b, 'payment')

        // 多房一張訂單：以 訂單+房型 聚合，避免同單多房只留第一間
        // room_price 為「單晚」房價 → 累加每一晚（含多房多晚），得整筆住宿總額
        const nightPrice = priceStr ? Number(priceStr) : null
        const key = `${order}|${roomName}`
        const prev = byOrder.get(key)
        if (prev) {
          prev.dates.add(date)
          if (nightPrice != null) prev.room_price = (prev.room_price ?? 0) + nightPrice
        } else {
          byOrder.set(key, {
            traiwan_order: order, room_name: roomName, guest_name: guest, guest_phone: phone,
            source, platform: mapTraiwanPlatform(source),
            room_price: nightPrice,
            paid: payment === 'BACK_PAYMENT_PAID',
            dates: new Set([date]),
          })
        }
      }
    }
    console.log(`📊 掃描 ${DAYS_AHEAD} 天，聚合到 ${byOrder.size} 筆訂單`)

    // 逐筆補詳情（通路訂單編號、入住人數、特殊需求）；同一訂單多房共用一次詳情，快取避免重複請求
    const out: TraiwanBooking[] = []
    let dumped = false
    let minsuId = ''   // 民宿 place id（出站同步 get_rooms_info 需要）
    const detailCache = new Map<string, { channel_id: string; num_guests: number | null; special: string }>()
    for (const acc of byOrder.values()) {
      const dates = [...acc.dates].sort()
      const check_in = dates[0]
      const check_out = addDays(dates[dates.length - 1], 1)
      let channel_id = '', num_guests: number | null = null, special = ''
      const cached = detailCache.get(acc.traiwan_order)
      if (cached) { channel_id = cached.channel_id; num_guests = cached.num_guests; special = cached.special }
      else try {
        const html = await postInPage(page, SHOW_ORDER_URL, { order: acc.traiwan_order })
        if (!dumped) { await dumpHtml('order-detail-sample', html); dumped = true }
        if (!minsuId) minsuId = (html.match(/<belong_to>[\s\S]*?<id>(place-[0-9a-f]+)/i) ?? [])[1] ?? ''
        // 通路訂單編號在內嵌 XML 標籤 <channel_order_id>（純文字頁面無此資訊）；退回純文字 regex 備援
        channel_id = (html.match(/<channel_order_id>\s*(?:<!\[CDATA\[)?\s*([0-9]{4,})/i) ?? [])[1] ?? ''
        const text = stripTags(html)
        if (!channel_id) channel_id = (text.match(/通路訂單\s*編號[^0-9]*([0-9]{4,})/) ?? [])[1] ?? ''
        // 入住旅客：「3位成人」或「2位成人 1位兒童」→ 取成人數，有兒童一併加總。
        // 此資訊在詳情頁的 <script>/XML 區塊，stripTags 會整段移除，故直接在原始 html 上比對。
        const pax = html.match(/入住旅客[：:]\s*(\d+)\s*位(?:成人)?(?:[^0-9<]*?(\d+)\s*位(?:兒童|孩童|小孩))?/)
        num_guests = pax ? Number(pax[1]) + (pax[2] ? Number(pax[2]) : 0) : null
        const note = text.match(/備註\s*(.{0,120}?)\s*(?:入住旅客|後台備註|若想以 ?Email|Agoda|訂單資訊|$)/)
        special = (note?.[1] ?? '').trim()
        detailCache.set(acc.traiwan_order, { channel_id, num_guests, special })
      } catch { /* 詳情失敗仍保留基本資料 */ }

      out.push({
        traiwan_order: acc.traiwan_order, room_name: acc.room_name, guest_name: acc.guest_name,
        guest_phone: acc.guest_phone, source: acc.source, platform: acc.platform,
        room_price: acc.room_price, paid: acc.paid,
        check_in, check_out, channel_id, num_guests, special,
      })
    }

    // 出站同步（系統直客/客服訂房 → TRAIWAN 設滿／取消開回）。預設不啟用，設 TRAIWAN_OUTBOUND_SYNC=true 才跑。
    let outDiag: OutDiag = {}
    try { outDiag = await outboundSync(page, minsuId || process.env.TRAIWAN_MINSU || '') }
    catch (e) { outDiag = { skip: 'exception', error: e instanceof Error ? e.message : String(e) }; console.log(`⚠ 出站同步失敗：${outDiag.error}`) }

    return { records: out, okDays, outDiag }
  } finally {
    await browser.close()
  }
}

// ─── 入站取消：TRAIWAN 已取消的 OTA 單 → 系統同步取消（房間開回）（#2）─────────────
async function cancelDisappeared(aliveOrders: Set<string>, okDays: number): Promise<number> {
  if (process.env.TRAIWAN_OUTBOUND_SYNC !== 'true') return 0  // 與雙向同步同一開關
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const userId = process.env.TRAIWAN_USER_ID
  if (!supabaseUrl || !serviceKey || !userId) return 0
  // 掃描若大半失敗，不可據此判定取消，避免誤殺
  if (okDays < Math.max(1, Math.floor(DAYS_AHEAD / 2))) {
    console.log(`↩ 掃描成功天數不足（${okDays}/${DAYS_AHEAD}），略過入站取消`); return 0
  }
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })
  const windowEnd = addDaysTW(TODAY, DAYS_AHEAD)   // 掃描涵蓋 [TODAY, windowEnd)
  const { data: rows } = await admin.from('bookings')
    .select('id, guest_name, check_in, check_out, raw_data')
    .eq('user_id', userId).eq('source', 'traiwan')
    .in('status', ['pending', 'confirmed'])
    .gt('check_out', TODAY).lt('check_in', windowEnd)
  let cancelled = 0
  for (const r of (rows ?? []) as Array<{ id: string; guest_name: string | null; check_in: string; check_out: string; raw_data: any }>) {
    const order = String(r.raw_data?.traiwan_order || '')
    if (!order || aliveOrders.has(order)) continue   // 仍在 TRAIWAN → 保留
    const { error } = await admin.from('bookings')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', r.id)
    if (error) console.log(`⚠ 取消 ${r.id} 失敗：${error.message}`)
    else { cancelled++; console.log(`🗑 TRAIWAN 已取消 → 系統取消：${r.guest_name ?? ''} ${r.check_in}~${r.check_out}`) }
  }
  console.log(`📥 入站取消：${cancelled} 筆`)
  return cancelled
}

// ─── 寫入同步診斷到 Supabase（繞過讀不到 Actions log）────────────────────────────
async function writeSyncLog(okDays: number, cancelled: number, outDiag: OutDiag) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const userId = process.env.TRAIWAN_USER_ID
  if (!supabaseUrl || !serviceKey || !userId) return
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })
  const { error } = await admin.from('traiwan_sync_log').insert({
    user_id: userId, ok_days: okDays,
    accommodation: (outDiag.accommodation as string) ?? null,
    detail: { ...outDiag, cancelled },
  })
  if (error) console.log(`⚠ sync log 寫入失敗：${error.message}`)
}

// ─── 出站同步：系統 → TRAIWAN（設滿／開回）─────────────────────────────────────
type OutDiag = Record<string, unknown>
async function outboundSync(page: Page, minsuId: string): Promise<OutDiag> {
  const diag: OutDiag = {}
  if (process.env.TRAIWAN_OUTBOUND_SYNC !== 'true') { console.log('↩ 出站未啟用'); return { skip: 'disabled' } }
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const userId = process.env.TRAIWAN_USER_ID
  if (!supabaseUrl || !serviceKey || !userId) { console.log('⚠ 出站缺 Supabase'); return { skip: 'no_supabase' } }

  // 民宿代碼偵測：env > 訂單詳情 minsuId > 進房間管理頁（帶 butler ?user=，攔截頁面自身的 get_rooms_info 請求，再退回 DOM/cookie）
  let accommodation = process.env.TRAIWAN_MINSU || minsuId || ''
  diag.acc_from = accommodation ? (process.env.TRAIWAN_MINSU ? 'env' : 'order') : ''
  if (!accommodation) {
    const butler = await page.evaluate(() =>
      (document.querySelector('a[href*="user=user-"]') as HTMLAnchorElement | null)?.href.match(/user=(user-[0-9a-f]+)/)?.[1]
      || (location.href.match(/user=(user-[0-9a-f]+)/) || [])[1] || '').catch(() => '')
    diag.butler = butler || null
    let captured = ''
    const onReq = (req: { url(): string }) => {
      const m = req.url().match(/get_rooms_info\.php\?[^#]*?[?&]accommodation=([^&]+)/)
      if (m && !captured) captured = decodeURIComponent(m[1])
    }
    page.on('request', onReq as any)
    const mgtUrl = butler ? `${ROOM_MGT_URL}?user=${butler}` : ROOM_MGT_URL
    await page.goto(mgtUrl, { waitUntil: 'networkidle', timeout: 30_000 }).catch(() => {})
    await page.waitForTimeout(2500)
    page.off('request', onReq as any)
    accommodation = captured || await detectAccommodation(page)
    diag.acc_from = captured ? 'intercept' : (accommodation ? 'dom' : '')
    diag.mgt_url = mgtUrl
  }
  diag.accommodation = accommodation || null
  if (!accommodation) { console.log('⚠ 找不到民宿代碼'); return { ...diag, skip: 'no_accommodation' } }
  console.log(`🏠 民宿代碼：${accommodation}`)
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })

  // 系統佔用（所有有效訂單 + 官網訂房）與我方關房（owner_block），以房號+日期為鍵
  const { keys } = await computeOccupiedNights(admin, userId)
  const blockKeys = await computeOwnerBlockNights(admin, userId)

  // 讀 TRAIWAN 房態（未來 DAYS_AHEAD+ 天）
  const days = Math.max(DAYS_AHEAD + 5, 60)
  const raw = await getInPage(page, `${ROOMS_INFO_URL}?accommodation=${encodeURIComponent(accommodation)}&beginning_date=${TODAY}&days=${days}`)
  let resp: any
  try { resp = JSON.parse(raw) } catch { console.log('⚠ 房態非 JSON'); return { ...diag, skip: 'rooms_not_json', raw_head: raw.slice(0, 200) } }
  if ((resp?.result || '').toUpperCase() !== 'SUCCESS') { console.log(`⚠ 房態讀取失敗：${resp?.message || ''}`); return { ...diag, skip: 'rooms_not_success', message: resp?.message ?? null } }

  const vals = (x: any) => Array.isArray(x) ? x : (x && typeof x === 'object' ? Object.values(x) : [])
  type Cell = { room_id: string; room_name: string; open: boolean; sold: boolean; full: boolean; backend: boolean }
  const map = new Map<string, Cell>()
  for (const rt of vals(resp?.data?.room_types)) {
    const dates = (rt as any)?.dates || {}
    for (const date of Object.keys(dates)) {
      for (const room of vals(dates[date]?.rooms)) {
        const r: any = room
        const no = String(r?.name || '').match(/\d{3}/)?.[0]
        if (!no) continue
        const status = r?.status || ''
        map.set(`${no}|${date}`, {
          room_id: r.id, room_name: r.name,
          open: status === 'OK_FOR_BOOKING', sold: !!(r?.room_reservation?.id),
          full: status === 'RESERVATION' || status === 'SYSTEM_RESERVATION',
          backend: status === 'LIMITED_BOOKING',
        })
      }
    }
  }

  // 我方曾變更紀錄（設滿或僅後台；今天以後）
  const { data: locks } = await admin.from('traiwan_locks').select('room_no, date').eq('user_id', userId).gte('date', TODAY)

  const toFull: Array<{ room: string; room_name: string; date: string }> = []
  const toBackend: Array<{ room: string; room_name: string; date: string }> = []
  const toOpen: Array<{ room: string; room_name: string; date: string }> = []
  const lockClosed: Array<{ user_id: string; room_no: string; date: string }> = []
  const lockOpened: Array<{ room_no: string; date: string }> = []
  const splitKey = (key: string) => { const [no] = key.split('|'); return { room_no: no, date: key.slice(no.length + 1) } }

  // 系統有訂單佔用 且 未售 且 非滿 → 設滿；記錄（#3）
  for (const key of keys) {
    const cell = map.get(key)
    if (!cell || cell.sold) continue
    const { room_no, date } = splitKey(key)
    lockClosed.push({ user_id: userId, room_no, date })
    if (!cell.full) toFull.push({ room: cell.room_id, room_name: cell.room_name, date })
  }
  // 我方關房（owner_block）且非訂單佔用 且 未售 且 非僅後台 → 僅供後台；記錄（#5）
  for (const key of blockKeys) {
    if (keys.has(key)) continue
    const cell = map.get(key)
    if (!cell || cell.sold) continue
    const { room_no, date } = splitKey(key)
    lockClosed.push({ user_id: userId, room_no, date })
    if (!cell.backend) toBackend.push({ room: cell.room_id, room_name: cell.room_name, date })
  }
  // 我方曾變更、系統已無佔用且無關房 → 開回（非開放非售出者）；清紀錄（#4 / #6）
  for (const l of (locks ?? []) as Array<{ room_no: string; date: string }>) {
    const key = `${l.room_no}|${l.date}`
    if (keys.has(key) || blockKeys.has(key)) continue
    const cell = map.get(key)
    lockOpened.push({ room_no: l.room_no, date: l.date })
    if (cell && !cell.open && !cell.sold) toOpen.push({ room: cell.room_id, room_name: cell.room_name, date: l.date })
  }

  const roomAction = async (action: string, list: Array<{ room: string; room_name: string; date: string }>) => {
    for (let i = 0; i < list.length; i += 200) {
      const part = list.slice(i, i + 200)
      const r = await postInPage(page, ROOM_ACTION_URL, { action, room_dates: JSON.stringify(part) })
      if (!/"result"\s*:\s*"SUCCESS"/i.test(r)) throw new Error(`${action} 失敗：${r.slice(0, 120)}`)
    }
  }
  if (toFull.length) await roomAction('ROOM_FULL', toFull)
  if (toBackend.length) await roomAction('BACKEND_ONLY', toBackend)
  if (toOpen.length) await roomAction('OPEN_ROOM', toOpen)

  // 記錄變更／清除開回
  if (lockClosed.length) {
    const { error } = await admin.from('traiwan_locks').upsert(lockClosed, { onConflict: 'user_id,room_no,date', ignoreDuplicates: true })
    if (error) console.log(`⚠ 變更紀錄寫入失敗：${error.message}`)
  }
  for (const o of lockOpened) {
    await admin.from('traiwan_locks').delete().eq('user_id', userId).eq('room_no', o.room_no).eq('date', o.date)
  }
  console.log(`📤 出站同步：設滿 ${toFull.length}、僅後台 ${toBackend.length}、開回 ${toOpen.length}`)
  // 佔用但在房態 map 找不到對應格的鍵（診斷房號/日期對不上）
  const missed = [...keys].filter(k => !map.has(k)).slice(0, 8)
  return {
    ...diag,
    occupied: keys.size, blocks: blockKeys.size, cells: map.size,
    toFull: toFull.length, toBackend: toBackend.length, toOpen: toOpen.length,
    sample_full: toFull.slice(0, 5).map(x => `${x.room_name}|${x.date}`),
    missed_keys: missed,
    sample_cell_keys: [...map.keys()].slice(0, 5),
  }
}

// ─── 寫入 bookings ───────────────────────────────────────────────────────────

async function writeBookings(records: TraiwanBooking[]) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const userId = process.env.TRAIWAN_USER_ID
  if (!supabaseUrl || !serviceKey || !userId) {
    console.warn('⚠️  未設定 Supabase 環境變數，僅顯示：')
    console.table(records.map(r => ({ r: r.room_name, g: r.guest_name, in: r.check_in, out: r.check_out, src: r.source, ch: r.channel_id, pax: r.num_guests })))
    return
  }
  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })
  const res = await upsertTraiwanBookings(supabase, userId, records as TraiwanRecord[])
  for (const e of res.errors) console.log(`⚠ ${e}`)
  console.log(`📊 bookings：新增 ${res.created}、補齊 ${res.updated}、略過 ${res.skipped}`)
}

// ─── 相容：今日入住名單 bnb_daily_records ─────────────────────────────────────

async function writeDailyRecords(records: TraiwanBooking[]) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const userId = process.env.TRAIWAN_USER_ID
  if (!supabaseUrl || !serviceKey || !userId) return
  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })

  const todayStays = records.filter(r => r.check_in <= TODAY && TODAY < r.check_out)
  if (todayStays.length === 0) return
  const rows = todayStays.map((r, i) => ({
    user_id: userId, date: TODAY, room_name: r.room_name,
    order_number: r.channel_id || r.traiwan_order, guest_name: r.guest_name || null,
    source: 'traiwan', sort_order: i, updated_at: new Date().toISOString(),
  }))
  const { error } = await supabase.from('bnb_daily_records')
    .upsert(rows, { onConflict: 'user_id,date,room_name', ignoreDuplicates: false })
  if (error) console.log(`⚠ bnb_daily_records 寫入失敗：${error.message}`)
  else console.log(`📊 今日入住名單：${rows.length} 筆`)
}

// ─── 主程式 ──────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n🏨 TRAIWAN 擷取 — ${TODAY}（未來 ${DAYS_AHEAD} 天）\n`)
  const missing = ['TRAIWAN_USERNAME', 'TRAIWAN_PASSWORD', 'GMAIL_IMAP_USER', 'GMAIL_APP_PASSWORD'].filter(k => !process.env[k])
  if (missing.length) { console.error(`❌ 缺少環境變數：${missing.join(', ')}`); process.exit(1) }

  const { records, okDays, outDiag } = await scrape()
  await writeBookings(records)
  await writeDailyRecords(records)
  const cancelled = await cancelDisappeared(new Set(records.map(r => r.traiwan_order)), okDays)
  await writeSyncLog(okDays, cancelled, outDiag)
  console.log('\n✅ 完成\n')
}

main().catch(e => { console.error(e); process.exit(1) })
