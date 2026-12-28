// 下訂即時查：旅客在官網下直訂的當下，用 TRAIWAN 已售清單確認該房型在所選日期是否
// 已被（OTA 通路或後台）訂走。補足「本地 bookings 尚未同步到最新 OTA 單」造成的跨通路超賣。
//
// 原理：GitHub Actions 每次登入 TRAIWAN 後，把 session cookie 存進 automation_sessions。
// 這裡 server-side 直接帶那組 cookie fetch 已售清單 API（純 HTTP，不用瀏覽器、不裝套件）。
// cookie 無/過期/網路異常 → checked=false，呼叫端一律放行（fail-open），絕不因基礎設施問題擋真客人。
import type { SupabaseClient } from '@supabase/supabase-js'
import { traiwanRoomKeyword } from './traiwan-ingest'

const SOLD_LIST_URL =
  'https://pms.traiwan.com/place/accommodation/butler/reservation/calendar_reservation/butler_side/ajax/get_room_sold_list.php'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

function addDays(ymd: string, n: number): string {
  const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
function tagVal(xml: string, name: string): string {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i'))
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : ''
}

type TraiwanState = { cookies?: Array<{ name: string; value: string; domain?: string }> }

// 讀 Actions 存的 TRAIWAN cookie，組成 Cookie 標頭；查不到回 null
async function traiwanCookieHeader(admin: SupabaseClient, userId: string): Promise<string | null> {
  let state: TraiwanState | null = null
  for (const key of [`traiwan:${userId}`, 'traiwan:default']) {
    const { data } = await admin.from('automation_sessions').select('storage_state').eq('key', key).maybeSingle()
    if (data?.storage_state) { state = data.storage_state as TraiwanState; break }
  }
  if (!state) {
    const { data } = await admin.from('automation_sessions').select('storage_state')
      .like('key', 'traiwan:%').order('updated_at', { ascending: false }).limit(1).maybeSingle()
    state = (data?.storage_state as TraiwanState | undefined) ?? null
  }
  const jar = (state?.cookies ?? [])
    .filter((c) => (c.domain || '').includes('traiwan.com'))
    .map((c) => `${c.name}=${c.value}`)
  return jar.length ? jar.join('; ') : null
}

// 查單一日期的已售清單；回 XML（SUCCESS）或 null（失敗/未登入）
async function soldListForDate(cookie: string, date: string): Promise<string | null> {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 4000)
    const res = await fetch(SOLD_LIST_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': UA,
        Cookie: cookie,
      },
      body: `date=${encodeURIComponent(date)}`,
      signal: ctrl.signal,
    }).finally(() => clearTimeout(timer))
    const text = await res.text()
    return /SUCCESS/i.test(tagVal(text, 'result') || text.slice(0, 200)) ? text : null
  } catch { return null }
}

// 某日 sold-list XML 裡，對應到某關鍵字的已售（FINISH）房間數
function occupiedOfKeyword(xml: string, kw: string): number {
  let n = 0
  for (const b of xml.match(/<room_reservation>[\s\S]*?<\/room_reservation>/gi) ?? []) {
    if (tagVal(b, 'status') !== 'FINISH') continue
    const roomName = tagVal(b.match(/<room_type>[\s\S]*?<\/room_type>/i)?.[0] ?? '', 'name')
    if (traiwanRoomKeyword(roomName) === kw) n++
  }
  return n
}

export interface TraiwanCheck { conflict: boolean; checked: boolean; detail?: string }

// 回 conflict=true 代表 TRAIWAN 顯示該房型所選日期已滿 → 呼叫端應擋下。
// checked=false 代表無法查（無 cookie/過期/逾時）→ 呼叫端放行。
export async function checkTraiwanConflict(
  admin: SupabaseClient,
  opts: { userId: string; propertyName: string; checkIn: string; checkOut: string },
): Promise<TraiwanCheck> {
  const kw = traiwanRoomKeyword(opts.propertyName)
  if (!kw) return { conflict: false, checked: false, detail: '房型無法對應 TRAIWAN 關鍵字' }
  const cookie = await traiwanCookieHeader(admin, opts.userId)
  if (!cookie) return { conflict: false, checked: false, detail: '無 TRAIWAN session' }

  // 同關鍵字的房型數＝可售庫存池；占用數達到此數才算真的沒房（避免同關鍵字多房誤殺）
  const { data: props } = await admin.from('properties').select('name')
    .eq('user_id', opts.userId).eq('status', 'active')
  const poolSize = Math.max(1, (props ?? []).filter((p: { name: string }) => traiwanRoomKeyword(p.name) === kw).length)

  // 逐晚平行查
  const nights: string[] = []
  for (let d = opts.checkIn; d < opts.checkOut; d = addDays(d, 1)) nights.push(d)
  const xmls = await Promise.all(nights.map(d => soldListForDate(cookie, d)))

  let anyChecked = false
  for (let i = 0; i < nights.length; i++) {
    const xml = xmls[i]
    if (xml == null) continue              // 這晚查不到 → 略過（不據此擋）
    anyChecked = true
    if (occupiedOfKeyword(xml, kw) >= poolSize) {
      return { conflict: true, checked: true, detail: `${nights[i]} ${kw} 已滿（TRAIWAN ${poolSize} 間已售完）` }
    }
  }
  return { conflict: false, checked: anyChecked }
}
