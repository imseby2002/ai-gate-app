// 名單匯出成廣告平台「客戶名單」檔（前端共用，不含伺服器相依）
// Google Ads Customer Match：https://support.google.com/google-ads/answer/7476159、/answer/7659867
//   固定 6 欄英文標題 Email、Phone、First Name、Last Name、Country、Zip；電話用 E.164（含 + 與國碼）；國家用 ISO 兩碼
// Meta 自訂廣告受眾客戶名單：https://developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences
//   欄位 EMAIL、PHONE、COUNTRY；Email 去空白轉小寫；電話去掉符號與開頭 0、前面加國碼；國家用小寫 ISO 兩碼

export type LeadForExport = { email?: string | null; emails?: string[] | null; phoneE164?: string | null }

// 依國碼判斷國家（最長前綴優先）
const CALLING_CODES: [string, string][] = [
  ['886', 'TW'], ['852', 'HK'], ['853', 'MO'], ['855', 'KH'], ['856', 'LA'], ['84', 'VN'], ['86', 'CN'], ['81', 'JP'],
  ['82', 'KR'], ['65', 'SG'], ['60', 'MY'], ['66', 'TH'], ['62', 'ID'], ['63', 'PH'], ['61', 'AU'], ['44', 'GB'], ['1', 'US'],
]

export function countryFromE164(phone?: string | null): string {
  const digits = (phone ?? '').replace(/^\+/, '')
  if (!/^\d{7,15}$/.test(digits)) return ''
  return CALLING_CODES.find(([code]) => digits.startsWith(code))?.[1] ?? ''
}

function cleanEmail(e?: string | null) {
  const v = (e ?? '').trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : ''
}

function cleanE164(p?: string | null) {
  const digits = (p ?? '').replace(/[^\d+]/g, '')
  return /^\+\d{8,15}$/.test(digits) ? digits : ''
}

/** 每個 Email 一列（同一家有多個 Email 各一列，電話放第一列）；沒有 Email 也沒有電話的略過 */
function expand(leads: LeadForExport[]) {
  const out: { email: string; phone: string }[] = []
  const seen = new Set<string>()
  for (const l of leads) {
    const phone = cleanE164(l.phoneE164)
    const emails = [...new Set([...(l.emails ?? []), l.email ?? ''].map(cleanEmail).filter(Boolean))]
    const rows = emails.length ? emails.map((email, i) => ({ email, phone: i === 0 ? phone : '' })) : [{ email: '', phone }]
    for (const r of rows) {
      if (!r.email && !r.phone) continue
      const key = `${r.email}|${r.phone}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(r)
    }
  }
  return out
}

function toCsv(rows: string[][]) {
  return rows.map(r => r.map(v => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',')).join('\n') + '\n'
}

/** Google Ads Customer Match（未雜湊純文字，Google 上傳時會自行雜湊） */
export function googleCustomerMatchCsv(leads: LeadForExport[]) {
  const rows = expand(leads).map(r => [r.email, r.phone, '', '', r.phone ? countryFromE164(r.phone) : '', ''])
  return { csv: toCsv([['Email', 'Phone', 'First Name', 'Last Name', 'Country', 'Zip'], ...rows]), count: rows.length }
}

/** Meta 客戶名單（未雜湊純文字，於廣告管理員上傳時會自行雜湊） */
export function metaCustomerListCsv(leads: LeadForExport[]) {
  const rows = expand(leads).map(r => [r.email, r.phone.replace(/^\+/, ''), r.phone ? countryFromE164(r.phone).toLowerCase() : ''])
  return { csv: toCsv([['EMAIL', 'PHONE', 'COUNTRY'], ...rows]), count: rows.length }
}
