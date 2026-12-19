// 廣告受眾名單雜湊（伺服器端）：依 Meta 規則正規化後 SHA256
import { createHash } from 'crypto'
import { countryFromE164 } from '@/lib/marketing/ad-audience-export'

const sha = (v: string) => (v ? createHash('sha256').update(v).digest('hex') : '')

export type AudienceLead = { email?: string | null; emails?: string[] | null; phoneE164?: string | null }

/** 每個 Email 一列（電話放第一列），回傳雜湊後的 [EMAIL, PHONE, COUNTRY] */
export function metaHashedRows(leads: AudienceLead[]): string[][] {
  const out: string[][] = []
  const seen = new Set<string>()
  for (const l of leads) {
    const phoneRaw = (l.phoneE164 ?? '').replace(/[^\d+]/g, '')
    const phone = /^\+\d{8,15}$/.test(phoneRaw) ? phoneRaw.slice(1) : ''
    const country = phone ? countryFromE164('+' + phone).toLowerCase() : ''
    const emails = [...new Set([...(l.emails ?? []), l.email ?? ''].map(e => (e ?? '').trim().toLowerCase())
      .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))]
    const rows = emails.length ? emails.map((e, i) => [e, i === 0 ? phone : '', i === 0 ? country : '']) : [['', phone, country]]
    for (const [e, p, c] of rows) {
      if (!e && !p) continue
      const key = `${e}|${p}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push([sha(e), sha(p), sha(c)])
    }
  }
  return out
}
