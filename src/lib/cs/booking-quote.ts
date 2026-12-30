import { generateObject, type LanguageModel } from 'ai'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { computeStayPrice, checkStayAvailability } from '@/lib/booking/pricing'

const DATE_HINT_RE = /[0-9]{1,2}\s*月|[0-9]{1,2}[\/\-][0-9]{1,2}|今天|明天|後天|這週|這周|下週|下周|週末|周末|假日|晚|宿|入住|出發/

const ExtractSchema = z.object({
  enough: z.boolean(),
  roomName: z.string().nullable().optional(),
  checkIn: z.string().nullable().optional(),
  checkOut: z.string().nullable().optional(),
  guests: z.number().nullable().optional(),
})

interface PropRow {
  id: string; name: string; name_aliases: string[] | null; max_guests: number | null
  extra_guest_fee?: number | null; max_extra_beds?: number | null; extra_bed_fee?: number | null
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '')

function nightsBetween(checkIn: string, checkOut: string): number {
  const ci = new Date(`${checkIn}T00:00:00Z`).getTime()
  const co = new Date(`${checkOut}T00:00:00Z`).getTime()
  if (isNaN(ci) || isNaN(co) || co <= ci) return 1
  return Math.round((co - ci) / 86400000)
}

/**
 * 客服 bot 的房價報價，來源為訂房模組的權威定價（Plan A：每日價＋規則＋加人費）。
 * LLM 只負責抽房型名稱與日期；金額一律由 computeStayPrice 計算，確保與線上訂房一致。
 * bot 再依「促成工具箱」於客人猶豫時提供折扣/贈品，營造比 OTA 划算的感受。
 */
export async function buildBookingModuleQuote(
  supabase: SupabaseClient,
  userId: string,
  model: LanguageModel,
  conversationText: string,
  todayIso: string,
): Promise<string> {
  if (!DATE_HINT_RE.test(conversationText)) return ''

  const { data: props } = await supabase
    .from('properties').select('id, name, name_aliases, max_guests, extra_guest_fee, max_extra_beds, extra_bed_fee')
    .eq('user_id', userId).eq('status', 'active')
  const properties = (props ?? []) as PropRow[]
  if (!properties.length) return ''

  // 給小模型明確的相對日期錨點，避免「明天」被算成過去或錯誤日期
  const addDaysIso = (iso: string, n: number) => {
    const d = new Date(`${iso}T00:00:00Z`)
    if (isNaN(d.getTime())) return iso
    return new Date(d.getTime() + n * 86400000).toISOString().slice(0, 10)
  }
  const tomorrowIso = addDaysIso(todayIso, 1)
  const dayAfterIso = addDaysIso(todayIso, 2)

  let extracted
  try {
    const { object } = await generateObject({
      model,
      schema: ExtractSchema,
      prompt: `日期錨點（Asia/Taipei，務必嚴格依此換算，不可自行加減）：今天=${todayIso}、明天=${tomorrowIso}、後天=${dayAfterIso}。\n請從客服對話抽取訂房參數，並將相對日期（如「這週末」「住兩晚」）換算為西元 YYYY-MM-DD。\n可選房型：${properties.map(p => p.name).join('、')}\n\n對話：\n${conversationText.slice(-2000)}\n\n規則：只要有 roomName 與 checkIn 即可算 enough=true；若未提及退房日或住幾晚，預設住 1 晚（即 checkOut 為 checkIn 的隔日）。checkIn 不可早於今天 ${todayIso}。roomName 請對應上面房型原文。`,
    })
    extracted = object
  } catch {
    return ''
  }

  if (!extracted.enough || !extracted.checkIn) return ''

  const checkIn = extracted.checkIn
  let checkOut = extracted.checkOut
  if (!checkOut) {
    const ciDate = new Date(`${checkIn}T00:00:00Z`)
    if (!isNaN(ciDate.getTime())) {
      checkOut = new Date(ciDate.getTime() + 86400000).toISOString().slice(0, 10)
    }
  }
  if (!checkOut) return ''
  // 抽到過去日期 → 多半是相對日期換算錯誤（真實案例：「明天」被算成已過的日期，查到過去空房誤報有房），不報價
  if (checkIn < todayIso) return ''

  const target = extracted.roomName ? norm(extracted.roomName) : ''
  let prop = target
    ? (properties.find(p => norm(p.name) === target)
      ?? properties.find(p => (p.name_aliases ?? []).some(a => norm(a) === target))
      ?? properties.find(p => (norm(p.name).includes(target) || target.includes(norm(p.name)))))
    : undefined
  if (!prop && properties.length === 1) prop = properties[0]

  // 沒有指定單一房型（例如團體一次問多間／包棟），改列「每間房當日精算房價」表，
  // 讓 AI 用含假日/週末規則的實際房價組房型配置，而不是誤用基本價漏掉假日加價。
  if (!prop) {
    const cardLines: string[] = []
    for (const p of properties) {
      const { available } = await checkStayAvailability(supabase, userId, p.id, checkIn, checkOut)
      if (!available) continue
      const q = await computeStayPrice(supabase, userId, p.id, checkIn, checkOut, 1)
      if (!q || q.total <= 0) continue
      const nightly = q.perNight.map(n => `${n.date} $${n.amount.toLocaleString()}`).join('、')
      const feeNote = p.extra_guest_fee ? `；超過 ${p.max_guests ?? '—'} 人每人每晚加收 $${Number(p.extra_guest_fee).toLocaleString()}` : ''
      const bedNote = (p.max_extra_beds ?? 0) > 0 ? `；可加床最多 ${p.max_extra_beds} 床${p.extra_bed_fee ? `（每床每晚 $${Number(p.extra_bed_fee).toLocaleString()}）` : ''}` : ''
      cardLines.push(`▸ ${p.name}（最多 ${p.max_guests ?? '—'} 人）：每晚 ${nightly}${feeNote}${bedNote}`)
    }
    if (!cardLines.length) return ''
    return `【系統精算每間房當日房價（權威，已套用週末/假日等定價規則；報價一律用此金額，禁止改用基本價或自行加減）】
日期：${checkIn} ~ ${checkOut}（${nightsBetween(checkIn, checkOut)} 晚）
${cardLines.join('\n')}
── 若客人要訂多間房（團體／包棟），每間房的每晚金額一律用上方精算價，再依人數加人費、加床費相加；加總時務必使用上方金額，不可用基本價，也不可漏掉假日/週末加價。`
  }

  // 先查有沒有空房，不能只看算得出價格就當作有空——真實案例：房間當天已經有客人入住，
  // 客服 bot 卻照樣算出「優惠價」報給另一位客人，客人當場下單，結果根本沒有房可以給。
  const { available, conflictDates } = await checkStayAvailability(supabase, userId, prop.id, checkIn, checkOut)
  if (!available) {
    return `【系統查詢結果——權威資料，禁止自行判斷有空房】\n${prop.name}　${checkIn} ~ ${checkOut}\n這段期間已經被訂走，沒有空房（衝突日期：${conflictDates.join('、')}）。\n請誠實告知客人這個房型這段期間沒有空房，可以請客人換日期或換房型再問一次；絕對不可以自己算價格報給客人，也不可以說「目前有空房」「幫您保留」等話術。`
  }

  const quote = await computeStayPrice(supabase, userId, prop.id, checkIn, checkOut, extracted.guests ?? 1)
  if (!quote || quote.total <= 0) return ''

  const lines = quote.perNight.map(p => `  ${p.date} $${p.amount.toLocaleString()}`).join('\n')
  const extra = quote.extraGuestFee > 0 ? `\n  加人費 $${quote.extraGuestFee.toLocaleString()}` : ''
  const warn = quote.warnings.length ? `\n（${quote.warnings.join('；')}）` : ''

  const subsidyAmount = quote.nights >= 2 ? 2000 : 800
  const subsidyText = quote.nights >= 2 ? '2,000 元（第 1 晚 800 元＋連住第 2 晚 1,200 元）' : '800 元（宜蘭屬一般地區，第 1 晚最多折抵 800 元）'

  if (quote.hasPromotionalDiscount) {
    const promoNames = quote.promotionsApplied.join('、') || '早鳥專案特惠'
    return `【系統精算房價（權威資料，請原文引用此金額，禁止自行加減或重算）】
房型：${prop.name}
日期：${checkIn} ~ ${checkOut}（${quote.nights} 晚）
平日一般售價：$${quote.baseTotal.toLocaleString()} ${quote.currency}
專案特惠價：$${quote.total.toLocaleString()} ${quote.currency}（已享 ${promoNames}）
每日特惠明細：
${lines}${extra}
── 實收總計：$${quote.total.toLocaleString()} ${quote.currency}

【極重要：國旅補助與優惠互斥規定（最高原則，嚴禁重複疊加折扣，嚴禁虛報2,600定價）】
1. 本民宿 ${prop.name} 的平日一般售價為 $${quote.baseTotal.toLocaleString()} 元（本民宿絕無 2,600 等虛高定價，嚴禁對客人報 2,600 元！）。
2. 若客人要申請使用【國旅補助】：一律依【一般售價 $${quote.baseTotal.toLocaleString()} 元】計算，入住當天憑身分證正本由管家現場核銷折抵 ${subsidyText}，實付自付額只要【$${Math.max(0, quote.baseTotal - subsidyAmount).toLocaleString()} 元】！【絕對嚴禁】在專案特惠價 $${quote.total.toLocaleString()} 上再重複扣除補助（例如不可扣成更低的折上折）！
   - 若客人持有【觀光署中獎生日券】：每房每晚可再額外折抵 1,200 元（得與平日補助併用，折抵上限至一般售價為止，自付額最低為 0 元）。
3. 若客人選擇享有【${promoNames}】：直接享有專案特惠價 $${quote.total.toLocaleString()} 元，但【恕無法再申請國旅補助】或折抵其他專案！
4. 當客人詢問價格、或提到國旅補助／早鳥優惠時，請務必主動禮貌說明「優惠與補助恕無法重複併用，需二擇一」，並清楚列出兩種方案供客人評估何者最划算（例如：「方案 A：使用國旅補助，依一般售價 $${quote.baseTotal.toLocaleString()} 折抵 ${subsidyText}，實付自付額只要 $${Math.max(0, quote.baseTotal - subsidyAmount).toLocaleString()} 元」vs「方案 B：享有 ${promoNames} 特惠價 $${quote.total.toLocaleString()}」，由客人決定）！${warn}`
  }

  return `【系統精算房價（權威，與線上訂房同價；請原文引用此金額，禁止自行加減或重算）】
房型：${prop.name}
日期：${checkIn} ~ ${checkOut}（${quote.nights} 晚）
一般售價：$${quote.total.toLocaleString()} ${quote.currency}
${lines}${extra}
── 總計 $${quote.total.toLocaleString()} ${quote.currency}
（這是平日一般售價。本民宿無 2,600 等虛報定價，嚴禁報 2,600！若客人欲申請「國旅補助」，以此一般售價 $${quote.total.toLocaleString()} 為基準現場折抵補助款 ${subsidyText}，實付自付額為 $${Math.max(0, quote.total - subsidyAmount).toLocaleString()} 元。若客人另持有「觀光署生日券」，每房每晚可再折抵 1,200 元並得與平日補助併用。促成工具箱優惠恕不與國旅補助重複併用。）${warn}`
}
