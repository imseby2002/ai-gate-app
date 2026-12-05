import { generateText, type LanguageModel } from 'ai'
import { getBookingEntitlements } from '@/lib/booking/entitlements'

// 查無資料時附加在訊息尾巴的固定提示——真實案例：客人給的電話查無資料，AI 自己說
// 「已經請專員儘速人工核對資料，稍後會再與您聯繫」，但這裡根本沒有建立任何工單、
// 沒有通知任何人，客人會白等一場真人回覆永遠不會出現。查無資料的正確處理是「引導
// 客人換一種識別方式再查一次」，不是自稱已經轉真人——只有客人自己明確要求真人客服
// （觸發 HUMAN_ESCALATION_RE）系統才會真的建立工單通知真人。
export function noDataFoundSuffix(altMethods: string): string {
  return `（嚴禁提供、推測或捏造任何密碼、房號；請客人改提供${altMethods}再查一次；嚴禁跟客人說「已經為您安排專員」「已通知專員」「稍後會有人跟您聯繫」等話術——這裡沒有建立任何工單，客人明確要求真人客服時系統才會真的轉真人）`
}

// 姓名核對（模糊比對／圖片辨識）通過前，先跟客人確認候選姓名的固定問句格式——
// 真實案例：客人打「鄭妃君」，LLM 模糊比對成完全不同發音的「Ting Fen Cheng」就直接把
// 密碼給了；另一案例：客人只回「我在門口」（根本不是姓名），LLM 硬猜配對成功，還把「同
// 一組單號」底下全部房型的密碼一次洩漏。姓名比對只要不是「客人自己打的字串」逐字/子字串
// 對上系統資料，一律不能直接洩漏——先用這句固定問法跟客人核對，客人明確承認了，下一輪
// 用這個確認過的姓名重查才能真的給密碼。用固定字串（不是 LLM 自由發揮的句子），才能在
// 下一輪對話用同一個 regex 抓出候選姓名。
// ── 訂房平台提示 ──────────────────────────────────────────────
// 各平台的訂單號碼可不可靠不一樣：Booking.com／Agoda／AsiaYo 給客人的單號跟民宿收到的
// 一樣；Trip.com 大多不一樣；KKday、四方通行、易遊網等是經由 Agoda/Trip 中轉進來的，
// 客人手上的單號跟民宿收到的一定不同——這些只能靠姓名查。官網／電話／LINE 預訂沒有平台
// 單號，只能靠手機號碼。不強制先問平台（客人常直接給資料），客人有提到就拿來調整引導
// 與姓名比對範圍。
export type BookingPlatformHint = 'booking_com' | 'agoda' | 'asiayo' | 'trip_com' | 'reseller' | 'direct'

const PLATFORM_PATTERNS: [BookingPlatformHint, RegExp][] = [
  ['reseller', /kkday|四方通行|易遊網?|eztravel/gi],
  ['trip_com', /trip\.com|攜程|携程|ctrip|(?:在|從|用|透過|經由)\s*trip(?:\.com)?\b|\btrip\s*(?:訂|預訂|平台|網站|app)|^\s*trip\s*$/gi],
  ['booking_com', /booking\.com|繽客|缤客|(?:在|從|用|透過|經由)\s*booking(?:\.com)?\b|\bbooking\s*(?:訂|預訂|平台|網站|app)|^\s*booking\s*$/gi],
  ['agoda', /agoda|安可達/gi],
  ['asiayo', /asia\s*yo/gi],
  ['direct', /官網|官方網站|電話(?:預訂|訂房|訂的)|line\s*(?:預訂|訂房|訂的)|私訊(?:預訂|訂房|訂的)/gi],
]

const PLATFORM_LABEL: Record<BookingPlatformHint, string> = {
  booking_com: 'Booking.com', agoda: 'Agoda', asiayo: 'AsiaYo', trip_com: 'Trip.com',
  reseller: 'KKday／四方通行等中轉平台', direct: '官網／電話／LINE 預訂',
}

export function detectBookingPlatform(text: string): BookingPlatformHint | null {
  for (const [hint, re] of PLATFORM_PATTERNS) {
    re.lastIndex = 0
    if (re.test(text)) return hint
  }
  return null
}

// 客人把平台跟姓名打在同一則（例如「trip訂的 王小明」），拿掉平台字樣後剩下的才是姓名候選
export function stripPlatformMention(text: string): string {
  let t = text
  for (const [, re] of PLATFORM_PATTERNS) t = t.replace(re, ' ')
  return t
    .replace(/(訂房姓名|訂房大名|姓名|大名|名字)\s*[:：是]?/g, ' ')
    .replace(/(^|\s)(的|訂的|訂房|預訂|訂)(?=\s|$)/g, ' ')
    .replace(/[，,、/|:：]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(我是|我叫|我|是)\s*/, '')
    .replace(/^(的|訂的|訂房|預訂|訂)$/, '')
}

// 訂單號碼查無資料時，依客人提到的平台決定接下來要請客人提供什麼
export function orderLookupAltMethods(hint: BookingPlatformHint | null): string {
  if (hint === 'trip_com' || hint === 'reseller') {
    return `訂房姓名（${PLATFORM_LABEL[hint]}給旅客的訂單號碼跟民宿收到的不同，請直接用訂房時填寫的姓名查，英文拼音照訂房時的寫法）`
  }
  if (hint === 'direct') return '訂房時留的手機號碼'
  if (hint) return `訂房姓名，或再核對一次 ${PLATFORM_LABEL[hint]} 的訂單編號`
  return '訂房姓名，並順便詢問是透過哪個平台訂房（Booking.com／Agoda／AsiaYo／Trip.com／KKday／官網、電話、LINE 等）；官網、電話或 LINE 預訂的客人請改提供訂房手機號碼'
}

// 客人只回了平台名稱（通常是回答「請問是透過哪個平台訂房」）時，注入給回覆模型的引導
export function platformReplyGuidance(hint: BookingPlatformHint): string {
  const ask = hint === 'trip_com' || hint === 'reseller'
    ? `請客人直接提供訂房姓名（${PLATFORM_LABEL[hint]}給旅客的訂單號碼跟民宿收到的不同，不要再要求訂單號碼）`
    : hint === 'direct'
      ? '請客人提供訂房時留的手機號碼'
      : `請客人提供 ${PLATFORM_LABEL[hint]} 的訂單編號，或訂房姓名`
  return `【訂房平台】客人表示是透過「${PLATFORM_LABEL[hint]}」訂房（尚未查詢任何訂單資料，嚴禁提供或捏造密碼、房號）。${ask}。`
}

export const NAME_VERIFY_ASK_RE =/請問訂房登記的姓名是不是「([^」]{1,40})」/

// 客人沒說明來意就直接丟訂單號碼／手機號碼時，查到可給密碼的訂單也要先問這句，客人肯定才給
export const CHECKIN_INTENT_ASK = '請問您是今天要入住、需要查詢入住密碼嗎？'

/** 客人來意不明（沒問密碼、AI 也沒要求身份資料）時，查到可提供密碼的結果先不給，改問來意 */
export function wrapUnknownIntentResult(result: string): string {
  if (!result.includes(PASSWORD_READY_MARKER)) return result
  return `【訂單查詢結果】\n系統已找到客人的訂單，但客人還沒說明來意，現在絕對不能提供任何密碼或房號。\n請一字不改照抄以下這句話回覆客人，不要加其他文字：\n${CHECKIN_INTENT_ASK}`
}

function formatCheckinDate(date?: string | null): string {
  if (!date) return ''
  const m = date.match(/^\d{4}-(\d{2})-(\d{2})/)
  if (!m) return ''
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
  return `${Number(m[1])}/${Number(m[2])}${date.slice(0, 10) === today ? '（今天）' : ''}`
}

function buildNameVerifyPrompt(candidateName: string, checkinDate?: string | null): string {
  const d = formatCheckinDate(checkinDate)
  const ask = d ? `請問訂房登記的姓名是不是「${candidateName}」，入住日期是 ${d} 嗎？` : `請問訂房登記的姓名是不是「${candidateName}」呢？`
  return `【訂單查詢結果】\n系統找到一筆相符的旅客資料，需要先跟客人核對身份與入住日期，絕對不能直接提供密碼。\n請一字不改照抄以下這句話回覆客人，不要加其他文字：\n${ask}\n只有客人下一則訊息明確回覆「是/對/沒錯」等肯定語，系統才會在下一輪提供密碼；客人否認、不確定、或給了別的名字，一律不可提供任何密碼、房號，並引導客人改用訂單號碼或手機號碼查詢。`
}

// 用來判斷「客人這則訊息是不是在報一個人名」的正規表達式，只能抓「看起來像姓名的字串
// （沒有數字、沒有特殊符號）」這種形式特徵，抓不到語意——像「我在門口」這種完整句子，
// 一樣會通過這個形式檢查。之前用「排除常見應答詞」的做法治標不治本（每次都是遇到一個
// 新的非姓名短句才補一條規則），這裡改用 LLM 做語意判斷：這串文字看起來像不像一個人在
// 報自己的姓名，而不是在講別的事情（描述位置、回答是非題、閒聊等）。只有在已經先用
// NAME_ONLY_RE 做過形式篩選之後才呼叫，控制呼叫次數。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function looksLikeGuestName(text: string, model: LanguageModel): Promise<boolean> {
  try {
    const { text: reply } = await generateText({
      model,
      messages: [{
        role: 'user',
        content: `客服 AI 剛剛問了客人的訂房姓名，客人回覆：「${text}」\n\n請判斷這句話「是不是」客人在報自己的姓名（可以是中文姓名、英文姓名、或任何語言的人名）。如果客人講的其實是別的事情（例如描述自己的位置、回答是非題、打招呼、確認詞、問問題、跟姓名無關的一句話等），都不算報姓名。只回一個詞：YES 或 NO。`,
      }],
    })
    return /^\s*yes/i.test(reply)
  } catch {
    return true  // 判斷失敗就照舊往下走既有的查詢流程，不因為這一步失敗而擋住正常客人
  }
}

// 客人回覆「請問訂房登記的姓名是不是「XXX」呢？」時，判斷是不是明確的肯定答案。
// 真實案例：客人回「對對！」，舊版用固定 regex（只認得單獨一個「對」字或「是的／沒錯」
// 等固定詞語）判斷是否為肯定回覆，「對對！」不在清單裡，判定失敗，系統從此再也不會用
// 已核對過的姓名重新查詢，客人被卡在一直被要求提供手機號碼（但那組手機號碼本來就查不
// 到）的死循環裡，永遠拿不到密碼。跟 looksLikeGuestName 用一樣的思路：口語肯定回覆的
// 說法千變萬化，用固定詞語表列治標不治本，改用 LLM 做語意判斷。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function isAffirmativeReply(text: string, model: LanguageModel): Promise<'yes' | 'no' | 'unclear'> {
  try {
    const { text: reply } = await generateText({
      model,
      messages: [{
        role: 'user',
        content: `客服系統剛剛問了客人一個是非題，客人回覆：「${text}」\n\n請判斷客人的回覆是不是明確的肯定答案（各種口語說法都算，例如「對、對對、是、是的、沒錯、對啊、係、yes、就是我、答對了」等，不限於固定詞語）。如果是明確肯定，回 YES；如果是明確否定（不是、不對、錯了、不是我等），回 NO；如果客人答非所問、給了其他資訊、或含糊不清，回 UNCLEAR。只回一個詞：YES、NO 或 UNCLEAR。`,
      }],
    })
    const t = reply.trim().toUpperCase()
    if (t.startsWith('YES')) return 'yes'
    if (t.startsWith('NO')) return 'no'
    return 'unclear'
  } catch {
    return 'unclear'
  }
}

// 圖片辨識出的訂單號碼/姓名終究是 AI 視覺模型的「猜測」，不是客人親自打的資料——即使剛好
// 比對到系統裡一筆真實存在的訂單，也可能是辨識到別人的訂單截圖或不相關的圖片內容（真實
// 案例：客人只是在詢問訂房，自己都還沒訂房，卻因為傳了一張圖片，AI 就把「別人」的旅客
// 姓名與房門密碼整組洩漏出去）。查到資料後一律先跟客人核對是不是本人，不能直接給密碼；
// 跟客人自己打字輸入的訂單號碼／手機號碼（本人主動提供、不經過視覺辨識這層猜測）不同，
// 那兩種管道維持原本直接查詢、不受此限制。
const GUEST_NAME_LINE_RE = /・旅客姓名：([^\n]+)/

export function wrapImageDerivedResultForConfirm(resultText: string): string {
  // 只攔截「真的會洩漏密碼」的查詢結果——查無資料、尚未到入住時間、比對到多筆讓客人自己
  // 指認的清單，這些本來就不含密碼，原樣放行即可，不需要也不該被這裡的邏輯覆蓋掉。
  if (!resultText.includes('房門密碼：') && !resultText.includes('大門密碼：')) return resultText
  const m = resultText.match(GUEST_NAME_LINE_RE)
  if (!m?.[1]?.trim()) {
    // 圖片辨識到的訂單沒有登記旅客姓名，沒有東西可以拿來跟客人核對身份，
    // 安全起見不能直接給密碼，請客人改用文字輸入的方式查詢。
    return `【入住資訊查詢結果】\n從圖片中比對到系統裡的訂單資料，但這筆訂單沒有登記旅客姓名，圖片本身也無法作為身份證明，無法直接提供密碼。\n${noDataFoundSuffix('訂單號碼或手機號碼')}`
  }
  return buildNameVerifyPrompt(m[1].trim())
}

// 密碼開放時間判斷：checkinTime＝密碼／房號開放時間（客服系統 source_prefs.checkinTime，留空則同入住時間）；
// stayTime＝實際入住時間（訂房系統民宿資料 check_in_time，預設 15:00），回答客人「幾點入住」用這個。
// 真實案例：喬民宿入住 15:00，但 14:50 起就可以取密碼。
// 訂單系統與訂單密碼表(資料來源)兩條路徑共用，未到密碼開放時間一律不給密碼。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function checkBeforeCheckin(supabase: any, userId: string): Promise<{ before: boolean; checkinTime: string; stayTime: string; nowHHMM: string; checkoutTime: string }> {
  let checkinTime = ''

  // 1. 客服系統設定優先（source_prefs.checkinTime）——只有客服系統的用戶在此設定
  const { data: pref } = await supabase
    .from('cs_data_sources')
    .select('config')
    .eq('user_id', userId)
    .eq('type', 'source_prefs')
    .maybeSingle()
  checkinTime = ((pref?.config as { checkinTime?: string } | null)?.checkinTime || '').slice(0, 5)

  // 2. 實際入住時間：訂單系統/民宿資料的 check_in_time；密碼開放時間沒設定就用它
  const { data: profile } = await supabase
    .from('bnb_profiles')
    .select('check_in_time, check_out_time')
    .eq('user_id', userId)
    .maybeSingle()
  // 退房時間：退房日當天過了這個時間就不再給密碼（那間房當晚已是下一組客人）
  let checkoutTime = ((profile?.check_out_time as string) || '').slice(0, 5)
  if (!/^\d{2}:\d{2}$/.test(checkoutTime)) checkoutTime = '11:00'
  let stayTime = ((profile?.check_in_time as string) || '').slice(0, 5)
  if (!/^\d{2}:\d{2}$/.test(stayTime)) stayTime = /^\d{2}:\d{2}$/.test(checkinTime) ? checkinTime : '15:00'
  if (!/^\d{2}:\d{2}$/.test(checkinTime)) checkinTime = stayTime
  const nowHHMM = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit' })
  return { before: nowHHMM < checkinTime, checkinTime, stayTime, nowHHMM, checkoutTime }
}

export type CheckinTimingEvaluation =
  | { canReleasePassword: false; reason: 'FUTURE'; checkIn: string; checkOut: string; checkinTime: string; nowHHMM: string }
  | { canReleasePassword: false; reason: 'SAME_DAY_EARLY'; checkIn: string; checkOut: string; checkinTime: string; nowHHMM: string }
  | { canReleasePassword: false; reason: 'EXPIRED'; checkIn: string; checkOut: string; checkinTime: string; nowHHMM: string }
  | { canReleasePassword: true; reason: 'READY'; checkIn: string; checkOut: string; checkinTime: string; nowHHMM: string }

// 依入住日、退房日與入住時間嚴格判斷密碼是否可發放
export function evaluateCheckinTiming(
  checkIn: string,
  checkOut: string,
  checkinTime: string = '15:00',
  referenceDate?: string,
  referenceHHMM?: string,
  checkoutTime: string = '11:00',
): CheckinTimingEvaluation {
  const todayDate = referenceDate || new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
  const nowHHMM = referenceHHMM || new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit' })
  const cTime = /^\d{2}:\d{2}$/.test(checkinTime) ? checkinTime : '15:00'

  // 1. 尚未到入住日期（例如 9/9 查詢 9/11 入住的訂單）
  if (todayDate < checkIn) {
    return { canReleasePassword: false, reason: 'FUTURE', checkIn, checkOut, checkinTime: cTime, nowHHMM }
  }

  // 2. 入住日當天，但尚未到下午入住時間（例如 9/11 早上 11:00 查詢 15:00 入住）
  if (todayDate === checkIn && nowHHMM < cTime) {
    return { canReleasePassword: false, reason: 'SAME_DAY_EARLY', checkIn, checkOut, checkinTime: cTime, nowHHMM }
  }

  // 3. 超過退房日，或退房日當天已過退房時間（住宿期間已結束）。
  // 真實情境：12 號入住、13 號退房的客人記錯日期，13 號下午才來要密碼——那間房 13 號晚上
  // 已是下一組客人，絕不能給（否則會拿到下一組客人的新密碼）。
  const coTime = /^\d{2}:\d{2}$/.test(checkoutTime) ? checkoutTime : '11:00'
  if (checkOut && (todayDate > checkOut || (todayDate === checkOut && nowHHMM >= coTime))) {
    return { canReleasePassword: false, reason: 'EXPIRED', checkIn, checkOut, checkinTime: cTime, nowHHMM }
  }

  // 4. 入住期間內且已達入住時間（或入住次日退房日前）
  return { canReleasePassword: true, reason: 'READY', checkIn, checkOut, checkinTime: cTime, nowHHMM }
}

// 查詢結果帶這個標記＝已核對這位客人入住日已過、仍在住宿期間，可以提供密碼。
// webhook 看到它就不套用「今日尚未到密碼開放時間」的通用限制（例如 14 號入住、15 號凌晨才抵達）。
export const PASSWORD_READY_MARKER = '【密碼可提供】'

function readyNote(checkIn: string, checkOut: string, todayDate: string): string {
  return todayDate > checkIn
    ? `${PASSWORD_READY_MARKER}這位客人 ${checkIn} 入住、${checkOut} 退房，目前仍在住宿期間（入住日已過密碼開放時間，例如凌晨才抵達），請直接提供下方密碼；「今日尚未到密碼開放時間」只適用於今天才入住的客人。`
    : `${PASSWORD_READY_MARKER}今天入住且已過密碼開放時間，請直接提供下方密碼。`
}

function shiftDate(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// 客人「目前這一晚」的日期：還沒到今天的密碼開放時間（例如凌晨）就算昨晚，不早於入住日。
// 用來取對的那一天的房門密碼——凌晨抵達的客人不能拿到當天下午下一組客人的新密碼。
export function currentStayNight(checkIn: string, todayDate: string, nowHHMM: string, checkinTime: string): string {
  const night = nowHHMM < checkinTime ? shiftDate(todayDate, -1) : todayDate
  return night < checkIn ? checkIn : night
}

export function formatFutureBookingPrompt(
  orderLabel: string,
  guestName: string | null | undefined,
  checkIn: string,
  checkOut: string,
  roomDesc: string | null | undefined,
  checkinTime: string
): string {
  const realName = guestName && guestName !== '(Not available)' ? guestName : null
  const lines = [
    `【入住資訊查詢結果】`,
    `找到${orderLabel}的預訂資訊：`,
    realName ? `・旅客姓名：${realName}` : null,
    `・入住日期：${checkIn}`,
    `・退房日期：${checkOut}`,
    roomDesc ? `・預訂房型：${roomDesc}` : null,
    ``,
    `【尚未到入住日期・密碼發放說明】`,
    `・目前尚未到入住日期（您的入住日為 ${checkIn}）。`,
    `・為維護現場住客安全、隱私與房務清潔作業，大門與房門密碼將於【入住當天（${checkIn}）下午 ${checkinTime}】準時開放發放。`,
    `・請於入住日（${checkIn}）下午 ${checkinTime} 後，再次輸入訂單號碼或於對話中提出入住，系統將自動為您提供密碼與詳細入住指引。`,
    `（【系統最高安全指令】：此訂單入住日為 ${checkIn}，目前尚未到入住日，嚴禁提供、推測或捏造任何房門密碼或大門密碼。必須向客人確認已找到此筆預訂，並清楚告知密碼將於入住日 ${checkIn} 下午 ${checkinTime} 開放發放，請客人於該時間後再次輸入訂單號碼或詢問入住）`,
  ].filter(line => line !== null)
  return lines.join('\n')
}

export type EarlyGate = { password: string } | { opensAt: string } | null

export function formatSameDayEarlyPrompt(
  orderLabel: string,
  guestName: string | null | undefined,
  checkIn: string,
  checkOut: string,
  roomDesc: string | null | undefined,
  checkinTime: string,
  nowHHMM: string,
  earlyGate?: EarlyGate,
): string {
  const earlyGatePassword = earlyGate && 'password' in earlyGate ? earlyGate.password : null
  const earlyGateOpensAt = earlyGate && 'opensAt' in earlyGate ? earlyGate.opensAt : null
  const realName = guestName && guestName !== '(Not available)' ? guestName : null
  if (earlyGatePassword) {
    return [
      `【入住資訊查詢結果】`,
      `找到${orderLabel}的今日入住資訊：`,
      realName ? `・旅客姓名：${realName}` : null,
      `・入住日期：今日 ${checkIn}`,
      `・退房日期：${checkOut}`,
      roomDesc ? `・預訂房型：${roomDesc}` : null,
      ``,
      `【提前抵達・可先進大門】`,
      `・目前台灣時間 ${nowHHMM}，房間尚在整理，房門密碼將於今日 ${checkinTime} 開放提供。`,
      `・大門密碼：${earlyGatePassword}`,
      `・可先進大門寄放行李或在公共區域休息。`,
      `（【系統指令】：客人為今日入住且身份已核對，民宿主允許提前提供大門密碼。請主動提供上方大門密碼，告知可先放行李或在公共區域休息；房門密碼與房號仍嚴禁提供，告知今日 ${checkinTime} 後再詢問即可取得房門密碼）`,
    ].filter(line => line !== null).join('\n')
  }
  const lines = [
    `【入住資訊查詢結果】`,
    `找到${orderLabel}的今日入住資訊：`,
    realName ? `・旅客姓名：${realName}` : null,
    `・入住日期：今日 ${checkIn}`,
    `・退房日期：${checkOut}`,
    roomDesc ? `・預訂房型：${roomDesc}` : null,
    ``,
    `【尚未到入住時間・密碼發放說明】`,
    `・您好！您的入住日為今日（${checkIn}），目前台灣時間為 ${nowHHMM}，尚未到密碼開放時間（${checkinTime}）。`,
    `・房務人員正在為您進行房間清潔與消毒整備，大門與房門密碼將於【今日下午 ${checkinTime}】準時開放提供。`,
    `・請您於今日下午 ${checkinTime} 後再次輸入訂單號碼或提出入住，系統將立即提供房門與大門密碼及詳細入住指引。若需提前寄放行李，請聯繫工作人員。`,
    earlyGateOpensAt ? `・若需提早抵達寄放行李，大門密碼可於今日 ${earlyGateOpensAt} 起先提供，屆時再詢問即可。` : null,
    `（【系統最高安全指令】：今日為入住日，但目前時間 ${nowHHMM} 尚未到密碼開放時間 ${checkinTime}，嚴禁提供任何房門或大門密碼。請告知客人於今日 ${checkinTime} 後再次輸入訂單號碼或詢問入住即可取得密碼）`,
  ].filter(line => line !== null)
  return lines.join('\n')
}

export function formatExpiredBookingPrompt(
  orderLabel: string,
  guestName: string | null | undefined,
  checkIn: string,
  checkOut: string,
  roomDesc: string | null | undefined
): string {
  const realName = guestName && guestName !== '(Not available)' ? guestName : null
  const lines = [
    `【入住資訊查詢結果】`,
    `找到${orderLabel}的訂單紀錄：`,
    realName ? `・旅客姓名：${realName}` : null,
    `・入住日期：${checkIn}　退房日期：${checkOut}`,
    roomDesc ? `・房間：${roomDesc}` : null,
    ``,
    `【此訂單住宿期間已結束】`,
    `・該訂單入住日為 ${checkIn}，退房日為 ${checkOut}，目前已結束住宿並完成退房。`,
    `・若客人以為今天才入住（可能記錯入住日期），請客人再確認訂房日期；仍有疑問請聯繫工作人員協助。`,
    `・若有遺留物品確認或其他協助需求，請聯繫工作人員為您服務。`,
    `（【系統指令】：此訂單住宿期間已結束，嚴禁提供任何門鎖密碼）`,
  ].filter(line => line !== null)
  return lines.join('\n')
}

// 輔助函式：取得房型與大門密碼。若當日記錄尚未產生（或欄位為空），依系統「延續之後日期」原則，
// 自動回退尋找該房型最近一次設定過的有效密碼，避免因當日尚未開啟管理後台而誤報「尚未設定」。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resolveRoomAndGatePassword(
  supabase: any,
  userId: string,
  roomName: string,
  currentRoomPwd?: string | null,
  currentGatePwd?: string | null,
  referenceDate?: string
): Promise<{ room_password: string; gate_password: string }> {
  let roomPwd = currentRoomPwd?.trim() || ''
  let gatePwd = currentGatePwd?.trim() || ''

  const todayStr = referenceDate || new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })

  if (!roomPwd || !gatePwd) {
    const { data: latest } = await supabase
      .from('bnb_daily_records')
      .select('room_password, gate_password')
      .eq('user_id', userId)
      .eq('room_name', roomName)
      .lte('date', todayStr)
      .not('room_password', 'is', null)
      .neq('room_password', '')
      .order('date', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (latest) {
      if (!roomPwd && latest.room_password) roomPwd = latest.room_password.trim()
      if (!gatePwd && latest.gate_password) gatePwd = latest.gate_password.trim()
    }
  }

  // 大門密碼若仍為空，從全館任一有設定大門密碼的最近記錄繼承（全棟共用）
  if (!gatePwd) {
    const { data: latestGate } = await supabase
      .from('bnb_daily_records')
      .select('gate_password')
      .eq('user_id', userId)
      .lte('date', todayStr)
      .not('gate_password', 'is', null)
      .neq('gate_password', '')
      .order('date', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (latestGate?.gate_password) {
      gatePwd = latestGate.gate_password.trim()
    }
  }

  return {
    room_password: roomPwd || '（尚未設定，請聯繫工作人員）',
    gate_password: gatePwd || '（尚未設定，請聯繫工作人員）',
  }
}

// 入住當天、未到入住時間：民宿主開啟「提前提供大門密碼」時，回傳大門密碼讓客人先放行李/休息；
// 未開啟或大門密碼未設定則回傳 null（維持原本不給任何密碼）。房門密碼一律不在此提供。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resolveEarlyGatePassword(supabase: any, userId: string, roomName: string, todayDate: string, nowHHMM: string): Promise<EarlyGate> {
  const { data: profile } = await supabase.from('bnb_profiles').select('*').eq('user_id', userId).maybeSingle()
  if (!profile?.early_gate_access) return null
  // 大門密碼也要等到入住當天的開放時間（民宿後台自訂，預設 08:00）才給；真實案例：凌晨 00:32 就要給大門密碼
  const from = /^\d{2}:\d{2}/.test(String(profile.early_gate_from ?? '')) ? String(profile.early_gate_from).slice(0, 5) : '08:00'
  if (nowHHMM < from) return { opensAt: from }
  const { gate_password } = await resolveRoomAndGatePassword(supabase, userId, roomName, null, null, todayDate)
  return gate_password.startsWith('（尚未設定') ? null : { password: gate_password }
}

// 依訂單號碼從「訂單系統」(bookings → bnb_daily_records) 查入住資訊與門鎖密碼。
// 嚴格執行入住日期與時間控管：未到入住日或未到下午 15:00 絕不提供任何密碼。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function queryBnbCheckin(supabase: any, userId: string, orderNum: string): Promise<string | null> {
  const { features } = await getBookingEntitlements(supabase, userId)
  if (!features.csIntegration) return null

  const todayDate = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
  const { checkinTime, nowHHMM, checkoutTime } = await checkBeforeCheckin(supabase, userId)

  // 1. 優先查 bookings 訂單表（支援一組單號對應多個房型）
  const { data: bookingRows } = await supabase
    .from('bookings')
    .select('property_id, guest_name, check_in, check_out, status')
    .eq('user_id', userId)
    .eq('platform_booking_id', orderNum)

  if (bookingRows && bookingRows.length > 0) {
    const checkIns = bookingRows.map((b: any) => b.check_in).filter(Boolean).sort()
    const checkOuts = bookingRows.map((b: any) => b.check_out).filter(Boolean).sort()
    const checkIn = checkIns[0] || todayDate
    const checkOut = checkOuts[checkOuts.length - 1] || checkIn
    const guestName = bookingRows[0].guest_name

    const roomNames: string[] = []
    for (const b of bookingRows) {
      if (b.property_id) {
        const { data: prop } = await supabase.from('properties').select('name').eq('id', b.property_id).maybeSingle()
        if (prop?.name) roomNames.push(prop.name)
      }
    }
    const roomDesc = roomNames.length ? roomNames.join('、') : null

    const timing = evaluateCheckinTiming(checkIn, checkOut, checkinTime, todayDate, nowHHMM, checkoutTime)
    if (!timing.canReleasePassword) {
      if (timing.reason === 'FUTURE') {
        return formatFutureBookingPrompt(`訂單「${orderNum}」`, guestName, checkIn, checkOut, roomDesc, checkinTime)
      }
      if (timing.reason === 'SAME_DAY_EARLY') {
        return formatSameDayEarlyPrompt(`訂單「${orderNum}」`, guestName, checkIn, checkOut, roomDesc, checkinTime, nowHHMM, await resolveEarlyGatePassword(supabase, userId, String(roomNames[0] ?? ''), todayDate, nowHHMM))
      }
      if (timing.reason === 'EXPIRED') {
        return formatExpiredBookingPrompt(`訂單「${orderNum}」`, guestName, checkIn, checkOut, roomDesc)
      }
    }

    const lines = [
      `【入住資訊查詢結果】`,
      `找到訂單「${orderNum}」：`,
      ...await formatBookingsWithPassword(supabase, userId, bookingRows, todayDate),
    ]
    return lines.join('\n')
  }

  // 2. 備用：從 bnb_daily_records 查 order_number
  const { data: dailyRows } = await supabase
    .from('bnb_daily_records')
    .select('date, room_name, room_password, gate_password, guest_name')
    .eq('user_id', userId)
    .eq('order_number', orderNum)
    .order('date', { ascending: true })

  if (dailyRows && dailyRows.length > 0) {
    const checkIn = dailyRows[0].date
    const lastDate = new Date(dailyRows[dailyRows.length - 1].date)
    lastDate.setDate(lastDate.getDate() + 1)
    const checkOut = lastDate.toLocaleDateString('sv-SE')
    const guestName = dailyRows[0].guest_name
    const roomNames = Array.from(new Set(dailyRows.map((r: any) => r.room_name).filter(Boolean)))
    const roomDesc = roomNames.length ? roomNames.join('、') : null

    const timing = evaluateCheckinTiming(checkIn, checkOut, checkinTime, todayDate, nowHHMM, checkoutTime)
    if (!timing.canReleasePassword) {
      if (timing.reason === 'FUTURE') {
        return formatFutureBookingPrompt(`訂單「${orderNum}」`, guestName, checkIn, checkOut, roomDesc, checkinTime)
      }
      if (timing.reason === 'SAME_DAY_EARLY') {
        return formatSameDayEarlyPrompt(`訂單「${orderNum}」`, guestName, checkIn, checkOut, roomDesc, checkinTime, nowHHMM, await resolveEarlyGatePassword(supabase, userId, String(roomNames[0] ?? ''), todayDate, nowHHMM))
      }
      if (timing.reason === 'EXPIRED') {
        return formatExpiredBookingPrompt(`訂單「${orderNum}」`, guestName, checkIn, checkOut, roomDesc)
      }
    }

    // 已到入住時間，可提供密碼（凌晨抵達的客人用昨晚那一天的紀錄）
    const night = currentStayNight(checkIn, todayDate, nowHHMM, checkinTime)
    const todayDaily = dailyRows.find((r: any) => r.date === night) || dailyRows[dailyRows.length - 1]
    const pw = await resolveRoomAndGatePassword(
      supabase,
      userId,
      todayDaily.room_name,
      todayDaily.room_password,
      todayDaily.gate_password,
      night
    )

    const lines = [
      `【入住資訊查詢結果】`,
      readyNote(checkIn, checkOut, todayDate),
      `找到訂單「${orderNum}」的入住資訊：`,
      todayDaily.guest_name ? `・旅客姓名：${todayDaily.guest_name}` : null,
      `・房間：${todayDaily.room_name || '（尚未設定，請聯繫工作人員）'}`,
      `・房門密碼：${pw.room_password}`,
      `・大門密碼：${pw.gate_password}`,
      `（以上資料為系統即時資料，請逐條提供給客人，不可省略任何一項；禁止捏造密碼數字。若客人使用外語（如英文），請務必將「旅客姓名、房間、房門密碼、大門密碼」等標籤與問候語翻譯為客人的語言提供）`,
    ].filter(Boolean).join('\n')
    return lines
  }

  // 3. 兩者皆查無資料
  return `【入住資訊查詢結果】\n查無訂單「${orderNum}」的資料，系統中沒有這筆訂單（有些訂房平台顯示給客人的訂單號跟系統收到的不同）。\n${noDataFoundSuffix('訂房姓名或手機號碼')}`
}

interface MatchedBookingRow { property_id: string | null; guest_name?: string | null; guest_phone?: string | null; check_in: string; check_out: string; status?: string }

// 把已核對身份的訂單列出房型、入住/退房日期與門鎖密碼。
// 呼叫端必須先確認身份已核對相符且入住時間已到。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function formatBookingsWithPassword(supabase: any, userId: string, rows: MatchedBookingRow[], todayDate: string): Promise<string[]> {
  const lines: string[] = []
  const { checkinTime, nowHHMM, checkoutTime } = await checkBeforeCheckin(supabase, userId)
  const night = currentStayNight(rows[0].check_in, todayDate, nowHHMM, checkinTime)
  // 雙重安全防禦：住宿已結束（過退房日，或退房日已過退房時間）一律不給密碼
  if (evaluateCheckinTiming(rows[0].check_in, rows[0].check_out, checkinTime, todayDate, nowHHMM, checkoutTime).reason === 'EXPIRED') {
    return [formatExpiredBookingPrompt('此', rows[0].guest_name, rows[0].check_in, rows[0].check_out, null)]
  }
  if (todayDate >= rows[0].check_in) lines.push(readyNote(rows[0].check_in, rows[0].check_out, todayDate))
  const realName = rows[0].guest_name && rows[0].guest_name !== '(Not available)' ? rows[0].guest_name : ''
  lines.push(realName ? `・旅客姓名：${realName}` : '')
  lines.push(`・入住：${rows[0].check_in}　退房：${rows[0].check_out}`)
  if (rows.length > 1) lines.push(`・共訂了 ${rows.length} 個房型，以下逐一列出：`)

  // 雙重安全防禦：若今日早於入住日，嚴禁輸出真實密碼
  if (todayDate < rows[0].check_in) {
    for (const booking of rows) {
      if (booking.property_id) {
        const { data: prop } = await supabase.from('properties').select('name').eq('id', booking.property_id).maybeSingle()
        if (prop?.name) lines.push(`・預訂房間：${prop.name}`)
      }
    }
    lines.push(`・門鎖密碼：（尚未到入住日，密碼將於入住當日 15:00 開放發放）`)
    return lines.filter(Boolean)
  }

  for (const booking of rows) {
    if (booking.property_id) {
      const { data: prop } = await supabase.from('properties').select('name').eq('id', booking.property_id).maybeSingle()
      if (prop?.name) {
        lines.push(`・房間：${prop.name}`)
        const { data: daily } = await supabase
          .from('bnb_daily_records')
          .select('room_password, gate_password')
          .eq('user_id', userId)
          .eq('date', night)
          .eq('room_name', prop.name)
          .maybeSingle()
        const pw = await resolveRoomAndGatePassword(supabase, userId, prop.name, daily?.room_password, daily?.gate_password, night)
        lines.push(`　房門密碼：${pw.room_password}`)
        lines.push(`　大門密碼：${pw.gate_password}`)
      } else {
        lines.push(`・房間密碼：（尚未設定，請聯繫工作人員確認）`)
      }
    } else {
      lines.push(`・房間密碼：（訂單尚未對應房型，請聯繫工作人員確認）`)
    }
  }
  lines.push(`（以上資料為系統即時資料，請逐條提供給客人，不可省略任何一項；禁止捏造密碼數字。若客人使用外語（如英文），請務必將「旅客姓名、房間、房門密碼、大門密碼」等標籤與問候語翻譯為客人的語言提供）`)
  return lines.filter(Boolean)
}

// 依手機號碼查訂單（比對末 9 碼，容忍 +886 / 0 開頭等格式差異）。
// 手機號碼視為與訂單號碼同等強度的身份憑證——比對到「唯一一筆」訂單即可在到達入住時間後給密碼；
// 未到入住日或未到 15:00 嚴禁給密碼；比對到多筆時只列清單不給密碼。
// 多筆訂單是否屬於同一位客人的同一次住宿（多房型）：姓名（忽略大小寫與空白）、入住日、退房日皆相同，且沒有任何一筆已取消
function isSameStay(rows: Array<{ guest_name?: string | null; check_in?: string | null; check_out?: string | null; status?: string | null }>): boolean {
  const norm = (v?: string | null) => (v ?? '').toLowerCase().replace(/\s+/g, '')
  const first = rows[0]
  if (!norm(first.guest_name)) return false
  return rows.every(r =>
    r.status !== 'cancelled' &&
    norm(r.guest_name) === norm(first.guest_name) &&
    r.check_in === first.check_in &&
    r.check_out === first.check_out)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function queryBookingByPhone(supabase: any, userId: string, rawPhone: string): Promise<string | null> {
  const { features } = await getBookingEntitlements(supabase, userId)
  if (!features.csIntegration) return null

  const digits = rawPhone.replace(/\D/g, '')
  if (digits.length < 8) return null
  const suffix = digits.slice(-9)

  const notFoundMsg = `【入住資訊查詢結果】\n查無電話「${rawPhone}」的訂單資料，系統中沒有符合的訂房紀錄。\n${noDataFoundSuffix('訂房姓名或訂單號碼')}`

  const todayDate = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
  const past = new Date(); past.setDate(past.getDate() - 3)
  const future = new Date(); future.setDate(future.getDate() + 180)

  const { data: candidates } = await supabase
    .from('bookings')
    .select('property_id, guest_name, guest_phone, check_in, check_out, status')
    .eq('user_id', userId)
    .not('guest_phone', 'is', null)
    .gte('check_in', past.toLocaleDateString('sv-SE'))
    .lte('check_in', future.toLocaleDateString('sv-SE'))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const matched = (candidates ?? []).filter((c: any) => (c.guest_phone ?? '').replace(/\D/g, '').endsWith(suffix))
  if (!matched.length) {
    // 真實案例：客人單獨傳電話號碼查密碼，guest_phone 欄位查無資料，但這組號碼其實是
    // 商家手動建檔時直接拿客人電話當「訂單號碼」登記進去的（bnb_daily_records.
    // order_number / bookings.platform_booking_id 剛好等於這組電話數字，guest_phone
    // 欄位本身反而是空的）——訂單系統路徑（queryBnbCheckin）本來就會查這兩個欄位，
    // 用同一組數字當訂單號碼再試一次，找到就直接回傳，找不到才是真的查無資料。
    const byOrderNum = await queryBnbCheckin(supabase, userId, digits)
    if (byOrderNum) return byOrderNum
    return notFoundMsg
  }

  const { checkinTime, nowHHMM, checkoutTime } = await checkBeforeCheckin(supabase, userId)

  // 同一位客人一次訂多間房（同名、同入住退房日、皆未取消）是同一筆住宿，不是「比對到多位客人」，
  // 照單筆流程處理：到入住時間後逐一列出各房型密碼（formatBookingsWithPassword 本來就支援多房型）。
  // 真實案例：客人用同一支電話訂了 201、202 兩間，被當成多筆要求重報姓名，AI 還自己編了
  // 「權限有限查不到密碼」的說法。姓名或日期不同、或有任何一筆已取消時，維持先請客人指認。
  if (matched.length > 1 && !isSameStay(matched)) {
    const lines = [`【入住資訊查詢結果】`, `找到 ${matched.length} 筆與電話「${rawPhone}」相符的訂單，請客人提供訂房姓名或訂單號碼以確認是哪一筆：`]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const b of matched.slice(0, 5)) lines.push(`・${b.guest_name ?? '（無姓名）'}｜入住 ${b.check_in} 退房 ${b.check_out}｜狀態：${b.status}`)
    lines.push(`（比對到多筆前，嚴禁提供任何一筆的密碼或房號；務必先讓客人自己指認）`)
    return lines.join('\n')
  }

  const b = matched[0]
  let roomName = ''
  if (b.property_id) {
    const { data: prop } = await supabase.from('properties').select('name').eq('id', b.property_id).maybeSingle()
    roomName = prop?.name ?? ''
  }

  const timing = evaluateCheckinTiming(b.check_in, b.check_out, checkinTime, todayDate, nowHHMM, checkoutTime)
  if (!timing.canReleasePassword) {
    if (timing.reason === 'FUTURE') {
      return formatFutureBookingPrompt(`電話「${rawPhone}」`, b.guest_name, b.check_in, b.check_out, roomName, checkinTime)
    }
    if (timing.reason === 'SAME_DAY_EARLY') {
      return formatSameDayEarlyPrompt(`電話「${rawPhone}」`, b.guest_name, b.check_in, b.check_out, roomName, checkinTime, nowHHMM, await resolveEarlyGatePassword(supabase, userId, roomName, todayDate, nowHHMM))
    }
    if (timing.reason === 'EXPIRED') {
      return formatExpiredBookingPrompt(`電話「${rawPhone}」`, b.guest_name, b.check_in, b.check_out, roomName)
    }
  }

  const lines = [`【入住資訊查詢結果】`, `找到電話「${rawPhone}」的訂單：`, ...await formatBookingsWithPassword(supabase, userId, matched, todayDate)]
  return lines.join('\n')
}

// 客人只報「訂房大名」、沒有訂單號碼時，依姓名查近期訂單（前 3 天～未來 180 天）。
// 找不到就是找不到，一律回「查無資料」；絕對不能讓 AI 在沒有比對到任何一筆訂單時，
// 自己說「已核對」「訂單已完成處理」等話術給客人。
//
// confirmedExactName：客人已經針對某個候選姓名明確回覆「是/對」之後，下一輪重查時傳入，
// 代表這個姓名已經跟客人核對過、不必再走模糊比對，也不必再問一次——傳入時只接受逐字/
// 子字串比對（等同精準比對），絕對不會再觸發 LLM 模糊比對。
//
// 真實案例：客人打「鄭妃君」，LLM 模糊比對配對到完全不同發音的「Ting Fen Cheng」就直接
// 給密碼；另一案例：客人只回「我在門口」（根本不是姓名），LLM 硬猜配對成功，還把「同一組
// 訂單號」底下全部房型（含不相干的其他客人）的密碼一次洩漏——因此模糊比對（LLM 猜測）
// 一律不能直接洩漏，只能先跟客人核對候選姓名；只有客人「自己打的字串」逐字/子字串比對到
// 系統資料，或客人已經核對確認過的姓名，才視為身份已驗證可以直接給密碼。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
// 真實案例：客人打中文姓名「江睿安」，系統訂單存的是這位客人證件上的羅馬拼音
// 「Chiang Juian」（台灣證件羅馬拼音常是本人自訂拼法，不一定照漢語拼音/通用拼音/
// 威妥瑪任一套規則）——原本完全交給 AI 從候選清單裡「自由心證」挑一筆或回 NONE，
// AI 這次沒挑中，客人被要求重打訂單編號，查了資料庫才發現訂單其實存在。
// 改成先讓 AI 只做「音譯成拼音候選」這個誤差較小的單一翻譯任務，比對決策本身則用
// 下面固定的編輯距離相似度門檻，行為確定、可稽核，也不會因為候選清單排序或措辭
// 不同而每次判斷不一致。找不到高相似度候選，或最高分兩筆分數太接近（可能撞名，
// 不確定指哪一筆）就直接放棄，退回原本「AI 自由心證挑一筆或 NONE」的既有流程——
// 兩層都失敗才是真的查無資料，不會比原本更容易誤判成同一人。
function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length
  if (m === 0) return n
  if (n === 0) return m
  const dp = new Array(n + 1)
  for (let j = 0; j <= n; j++) dp[j] = j
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j]
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1])
      prev = tmp
    }
  }
  return dp[n]
}

function nameSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1
  return 1 - levenshtein(a, b) / maxLen
}

async function transliterateToLatin(chineseName: string, model: LanguageModel): Promise<string[]> {
  try {
    const { text } = await generateText({
      model,
      messages: [{
        role: 'user',
        content: `請把這個中文姓名音譯成常見的羅馬拼音寫法（漢語拼音、通用拼音、威妥瑪拼音等台灣證件常見拼法都列出來，最多 4 種）：「${chineseName}」\n只回傳一個 JSON 字串陣列，不要有其他文字，例如：["Jiang Rui An","Chiang Jui An","Chiang Ruei An"]`,
      }],
    })
    const m = text.match(/\[[\s\S]*\]/)
    if (!m) return []
    const arr = JSON.parse(m[0])
    return Array.isArray(arr) ? arr.filter((s): s is string => typeof s === 'string').slice(0, 6) : []
  } catch { return [] }
}

// 門檻取 0.72：實測「Chiang Juian」對「江睿安」的音譯候選（如 Jiang Rui An／
// Chiang Jui An）相似度都能過關，但跟明顯不同姓氏、不同發音的候選相似度會落在
// 0.5 上下，抓得住差異，不會把完全不同的兩個人判成同一人。
const TRANSLITERATION_MATCH_THRESHOLD = 0.72

function matchByTransliteration<T extends { guest_name: string | null }>(
  candidates: T[], transliterations: string[],
): T | null {
  if (!transliterations.length) return null
  const norm = (s: string) => s.toLowerCase().replace(/[\s./-]/g, '')
  let best: { candidate: T; score: number } | null = null
  let secondBestScore = 0
  for (const c of candidates) {
    const g = norm(c.guest_name ?? '')
    if (!g) continue
    let candidateBest = 0
    for (const t of transliterations) candidateBest = Math.max(candidateBest, nameSimilarity(g, norm(t)))
    if (!best || candidateBest > best.score) {
      secondBestScore = best?.score ?? 0
      best = { candidate: c, score: candidateBest }
    } else if (candidateBest > secondBestScore) {
      secondBestScore = candidateBest
    }
  }
  if (!best || best.score < TRANSLITERATION_MATCH_THRESHOLD) return null
  // 最高分跟次高分太接近——可能是同名撞號，無法確定指哪一筆，不採用，交回原本流程
  if (secondBestScore >= best.score - 0.05) return null
  return best.candidate
}

export async function queryBookingByGuestName(supabase: any, userId: string, candidateName: string, model: LanguageModel, confirmedExactName?: string, platformHint?: BookingPlatformHint | null, confirmFirst = false): Promise<string | null> {
  const { features } = await getBookingEntitlements(supabase, userId)
  if (!features.csIntegration) return null

  const name = candidateName.trim()
  if (!name) return null
  const allowFuzzy = !confirmedExactName
  const lookupName = (confirmedExactName ?? candidateName).trim()
  if (!lookupName) return null

  const notFoundMsg = `【訂單查詢結果】\n查無旅客「${name}」的訂單資料，系統中沒有符合的訂房紀錄。\n（嚴禁自行推測或回覆「已找到」「已核對」「訂單已完成處理」等話術）\n${noDataFoundSuffix(platformHint === 'trip_com' || platformHint === 'reseller'
    ? '訂房時實際填寫的姓名寫法（例如英文拼音、姓氏順序對調）或手機號碼'
    : '訂單號碼或手機號碼')}`

  const past = new Date(); past.setDate(past.getDate() - 3)
  const future = new Date(); future.setDate(future.getDate() + 180)
  const pastStr = past.toLocaleDateString('sv-SE')
  const futureStr = future.toLocaleDateString('sv-SE')
  const norm = (s: string) => s.toLowerCase().replace(/[\s./-]/g, '')
  const n = norm(lookupName)

  const hasChinese = /[一-鿿]/.test(lookupName)

  // 近期範圍：昨天～7 天後。姓名（尤其中文對拼音）模糊比對時候選越少越不容易配錯人，
  // 先在「近期入住」＋「客人說的平台」範圍內比，找不到才放寬到全部候選。
  const todayTpe = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
  const shiftDay = (d: string, days: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + days); return x.toISOString().slice(0, 10) }
  const nearFrom = shiftDay(todayTpe, -1)
  const nearTo = shiftDay(todayTpe, 7)
  const dbPlatform = platformHint === 'booking_com' || platformHint === 'agoda' || platformHint === 'asiayo' || platformHint === 'trip_com' ? platformHint : null

  // 依序套用篩選條件，回傳第一個「篩完還有候選」的子集合；全部篩完都空就回原集合
  const narrow = <T,>(rows: T[], preds: ((r: T) => boolean)[]): T[] => {
    for (const p of preds) {
      const sub = rows.filter(p)
      if (sub.length) return sub
    }
    return rows
  }

  let translitCache: string[] | null = null
  const fuzzyMatchOne = async <T extends { guest_name: string | null }>(candidates: T[]): Promise<T | null> => {
    // 第一層：中文姓名先試確定性的拼音相似度比對（AI 只負責音譯，比對決策本身
    // 固定門檻、可稽核）；找不到高信心候選再退回下面既有的「AI 自由心證」流程。
    if (hasChinese) {
      if (!translitCache) translitCache = await transliterateToLatin(lookupName, model)
      const byTranslit = matchByTransliteration(candidates, translitCache)
      if (byTranslit) return byTranslit
    }
    try {
      const list = candidates.map((c, i) => `${i}: ${c.guest_name}`).join('\n')
      const { text } = await generateText({
        model,
        messages: [{
          role: 'user',
          content: `客人說他的訂房姓名是：「${lookupName}」\n系統中的訂單旅客姓名列表：\n${list}\n\n請嚴格判斷列表中「是否有」與客人所說明確屬於同一個人的姓名（中文與英文拼音互換、發音真的相近、姓氏在前或在後皆可視為相符）。客人說的內容如果根本不像是一個人名（例如是一句話、確認詞、地點描述等），或發音差異明顯，一律回 NONE，寧可漏掉也不要亂猜。\n若有明確相符的，只回傳該筆的編號數字；否則只回 NONE。不要有其他文字。`,
        }],
      })
      const m = text.trim().match(/^\d+/)
      if (m) {
        const idx = parseInt(m[0], 10)
        if (candidates[idx]) return candidates[idx]
      }
    } catch { /* 比對失敗就當查無資料，不阻斷主流程 */ }
    return null
  }

  // 由窄到寬逐層模糊比對，窄的範圍比到就不再往外找
  const fuzzyTiered = async <T extends { guest_name: string | null }>(candidates: T[], tiers: ((r: T) => boolean)[]): Promise<T | null> => {
    const tried = new Set<string>()
    for (const pred of [...tiers, () => true]) {
      const sub = candidates.filter(pred)
      const key = sub.map(c => candidates.indexOf(c)).join(',')
      if (!sub.length || tried.has(key)) continue
      tried.add(key)
      const one = await fuzzyMatchOne(sub)
      if (one) return one
    }
    return null
  }

  // 1. 優先查「每日入住」（bnb_daily_records）——這是民宿自己維護、資料最準確即時的來源，
  // 房號與密碼直接就在同一列，不像 bookings 需要另外查 properties/daily_records 兩層。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: dailyCandidates } = await supabase
    .from('bnb_daily_records')
    .select('room_name, guest_name, date, order_number, room_password, gate_password')
    .eq('user_id', userId)
    .not('guest_name', 'is', null)
    .gte('date', pastStr)
    .lte('date', futureStr)

  if (dailyCandidates?.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let dailyMatched = dailyCandidates.filter((c: any) => {
      const g = norm(c.guest_name ?? '')
      return !!g && (g.includes(n) || n.includes(g))
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const dailyNear = (c: any) => c.date >= nearFrom && c.date <= nearTo
    if (!dailyMatched.length && allowFuzzy) {
      const one = await fuzzyTiered(dailyCandidates, [dailyNear])
      if (one) dailyMatched = [one]
    }
    // 子字串比對到多筆不同人時，優先取近期入住的那幾筆
    if (dailyMatched.length > 1) dailyMatched = narrow(dailyMatched, [dailyNear])

    if (dailyMatched.length) {
      // 同一人、同一組訂單號可能橫跨多間房（同一 LINE 帳號一次訂好幾間房）——
      // 這種情況要視為「同一筆」，全部列出，不算撞號。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const distinctPeople = new Set(dailyMatched.map((c: any) => `${norm(c.guest_name)}|${c.order_number ?? c.date}`))
      if (distinctPeople.size === 1) {
        // 只有「客人打的字串」逐字對上系統姓名（或這是客人已核對確認過的姓名）才視為身份
        // 已驗證可以直接洩漏；只要是子字串比對或 LLM 模糊猜測、不是完全一樣，一律先跟客人
        // 核對候選姓名——真實案例：客人打「鄭妃君」，模糊比對配對到完全不同發音的
        // 「Ting Fen Cheng」就直接把密碼給了。
        if (norm(dailyMatched[0].guest_name ?? '') !== n || (confirmFirst && !confirmedExactName)) return buildNameVerifyPrompt(dailyMatched[0].guest_name, dailyMatched[0].date)
        const orderNum = dailyMatched[0].order_number
        // 同一組訂單號涵蓋的房型全部列出——客人可能包棟或一次訂多間房，身份已經逐字核對過
        // （見上面的 exact-match 檢查），不再另外用房間數量設上限卡住合法的多房訂單。
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const group = orderNum ? dailyCandidates.filter((c: any) => c.order_number === orderNum) : dailyMatched

        const { checkinTime, nowHHMM, checkoutTime } = await checkBeforeCheckin(supabase, userId)
        const todayDate = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
        const dates = (group as any[]).map(r => r.date).filter(Boolean).sort()
        const checkIn = dates[0] || todayDate
        const lastDate = new Date(dates[dates.length - 1] || checkIn)
        lastDate.setDate(lastDate.getDate() + 1)
        const checkOut = lastDate.toLocaleDateString('sv-SE')
        const roomDesc = Array.from(new Set((group as any[]).map(r => r.room_name).filter(Boolean))).join('、')

        const timing = evaluateCheckinTiming(checkIn, checkOut, checkinTime, todayDate, nowHHMM, checkoutTime)
        if (!timing.canReleasePassword) {
          if (timing.reason === 'FUTURE') {
            return formatFutureBookingPrompt(`旅客「${lookupName}」`, dailyMatched[0].guest_name, checkIn, checkOut, roomDesc, checkinTime)
          }
          if (timing.reason === 'SAME_DAY_EARLY') {
            return formatSameDayEarlyPrompt(`旅客「${lookupName}」`, dailyMatched[0].guest_name, checkIn, checkOut, roomDesc, checkinTime, nowHHMM, await resolveEarlyGatePassword(supabase, userId, String(group[0]?.room_name ?? ''), todayDate, nowHHMM))
          }
          if (timing.reason === 'EXPIRED') {
            return formatExpiredBookingPrompt(`旅客「${lookupName}」`, dailyMatched[0].guest_name, checkIn, checkOut, roomDesc)
          }
        }

        const lines = [`【訂單查詢結果】`, readyNote(checkIn, checkOut, todayDate), `找到旅客「${lookupName}」的入住資訊：`, `・旅客姓名：${dailyMatched[0].guest_name}`]
        // 多晚住宿只列「目前這一晚」的房間密碼（凌晨抵達算昨晚）
        const night = currentStayNight(checkIn, todayDate, nowHHMM, checkinTime)
        type NightRow = { date: string; room_name: string | null; room_password?: string | null; gate_password?: string | null }
        const nightRows = group as NightRow[]
        const tonight = nightRows.filter(r => r.date === night)
        const rowsToShow = tonight.length ? tonight : nightRows.filter(r => r.date === dates[dates.length - 1])
        if (rowsToShow.length > 1) lines.push(`・共訂了 ${rowsToShow.length} 個房型，以下逐一列出：`)
        for (const r of rowsToShow) {
          const roomName = r.room_name || '（尚未設定，請聯繫工作人員）'
          lines.push(`・房間：${roomName}`)
          const pw = await resolveRoomAndGatePassword(supabase, userId, r.room_name ?? '', r.room_password, r.gate_password, r.date)
          lines.push(`　房門密碼：${pw.room_password}`)
          lines.push(`　大門密碼：${pw.gate_password}`)
        }
        lines.push(`（以上資料為系統即時資料，請逐條提供給客人，不可省略任何一項；禁止捏造密碼數字。若客人使用外語（如英文），請務必將「旅客姓名、房間、房門密碼、大門密碼」等標籤與問候語翻譯為客人的語言提供）`)
        return lines.join('\n')
      }

      // 每日入住撞到不同人（同名不同訂單/日期）——不可洩漏，列摘要讓客人自己指認
      const lines: string[] = [`【訂單查詢結果】`, `找到 ${dailyMatched.length} 筆與「${lookupName}」相符的入住紀錄，請客人提供入住日期或訂單號碼以確認是哪一筆：`]
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of dailyMatched.slice(0, 5) as any[]) lines.push(`・${r.guest_name}｜${r.room_name || '（未指定房型）'}｜日期 ${r.date}`)
      lines.push(`（比對到多筆前，嚴禁提供任何一筆的密碼或房號；務必先讓客人自己指認）`)
      return lines.join('\n')
    }
  }

  // 2. 每日入住查無資料 → 退回查「訂單」（bookings，訂房模組同步進來的）。
  // Airbnb 的日曆同步基於隱私政策不會給真實姓名（固定回填「(Not available)」），
  // 排除掉，不然這種佔位字串會混進候選名單、也永遠比對不到客人講的真實姓名。
  const { data: candidates } = await supabase
    .from('bookings')
    .select('id, property_id, guest_name, check_in, check_out, status, platform')
    .eq('user_id', userId)
    .not('guest_name', 'is', null)
    .neq('guest_name', '(Not available)')
    .gte('check_in', pastStr)
    .lte('check_in', futureStr)
    .order('check_in', { ascending: true })
    .limit(200)

  if (!candidates?.length) return notFoundMsg

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let matched = candidates.filter((c: any) => {
    const g = norm(c.guest_name ?? '')
    return !!g && (g.includes(n) || n.includes(g))
  })

  // 簡單子字串比對不到，才交給 LLM 做模糊比對（中文姓名/拼音互換、姓氏順序），比對失敗一律當查無資料
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bookingNear = (c: any) => c.check_in <= nearTo && (c.check_out ?? c.check_in) >= nearFrom
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onPlatform = (c: any) => !!dbPlatform && c.platform === dbPlatform
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bookingTiers = dbPlatform ? [(c: any) => bookingNear(c) && onPlatform(c), bookingNear, onPlatform] : [bookingNear]
  if (!matched.length && allowFuzzy) {
    const one = await fuzzyTiered(candidates, bookingTiers)
    if (one) matched = [one]
  }
  if (matched.length > 1) matched = narrow(matched, bookingTiers)

  if (!matched.length) return notFoundMsg

  // 姓名比對到「唯一一筆」——但只有客人打的字串跟系統姓名逐字一樣（或這是客人已核對確認
  // 過的姓名）才視為身份已核對可以直接給密碼；子字串比對或 LLM 模糊猜測只要不是完全一樣，
  // 一律先跟客人核對候選姓名。比對到多筆（同名撞號）也不可洩漏，只列摘要讓客人自己指認。
  if (matched.length === 1) {
    if (norm(matched[0].guest_name ?? '') !== n || (confirmFirst && !confirmedExactName)) return buildNameVerifyPrompt(matched[0].guest_name, matched[0].check_in)
    const { checkinTime, nowHHMM, checkoutTime } = await checkBeforeCheckin(supabase, userId)
    const todayDate = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
    const b = matched[0]
    let roomName = ''
    if (b.property_id) {
      const { data: prop } = await supabase.from('properties').select('name').eq('id', b.property_id).maybeSingle()
      roomName = prop?.name ?? ''
    }

    const timing = evaluateCheckinTiming(b.check_in, b.check_out, checkinTime, todayDate, nowHHMM, checkoutTime)
    if (!timing.canReleasePassword) {
      if (timing.reason === 'FUTURE') {
        return formatFutureBookingPrompt(`旅客「${lookupName}」`, b.guest_name, b.check_in, b.check_out, roomName, checkinTime)
      }
      if (timing.reason === 'SAME_DAY_EARLY') {
        return formatSameDayEarlyPrompt(`旅客「${lookupName}」`, b.guest_name, b.check_in, b.check_out, roomName, checkinTime, nowHHMM, await resolveEarlyGatePassword(supabase, userId, roomName, todayDate, nowHHMM))
      }
      if (timing.reason === 'EXPIRED') {
        return formatExpiredBookingPrompt(`旅客「${lookupName}」`, b.guest_name, b.check_in, b.check_out, roomName)
      }
    }

    const lines = [`【訂單查詢結果】`, `找到旅客「${lookupName}」的訂單：`, ...await formatBookingsWithPassword(supabase, userId, matched, todayDate)]
    return lines.join('\n')
  }

  const lines: string[] = [`【訂單查詢結果】`, `找到 ${matched.length} 筆與「${lookupName}」相符的訂單，請客人提供入住日期或訂單號碼以確認是哪一筆：`]
  for (const b of matched.slice(0, 5)) {
    let roomName = ''
    if (b.property_id) {
      const { data: prop } = await supabase.from('properties').select('name').eq('id', b.property_id).maybeSingle()
      roomName = prop?.name ?? ''
    }
    lines.push(`・${b.guest_name}｜${roomName || '（未指定房型）'}｜入住 ${b.check_in} 退房 ${b.check_out}｜狀態：${b.status}`)
  }
  lines.push(`（比對到多筆前，嚴禁提供任何一筆的密碼或房號；務必先讓客人自己指認）`)
  return lines.join('\n')
}
