// 潛在客戶名單主檔（prospect_orgs）：電話正規化、去重鍵、批次寫入。
// 「潛在客戶電話行銷」與「名單蒐集」共用，跨多次搜尋以 dedup_key 去重累積。
import { createHash } from 'crypto'

// ─── Phone normalisation (TW-first, E.164) ────────────────────────────────────
export function normalizePhone(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  // keep leading + before stripping
  const hasPlus = raw.trimStart().startsWith('+')
  const p = raw.replace(/[\s\-().]/g, '').replace(/^\+/, '')
  if (!p || p.length < 7) return undefined

  // already has country code (e.g. 84xxxxxxxxx for Vietnam, 886xxxxxxxx for Taiwan)
  if (hasPlus && /^\d{10,15}$/.test(p)) return `+${p}`

  // Taiwan mobile: 09xxxxxxxx → +8869xxxxxxxx
  if (/^09\d{8}$/.test(p)) return `+886${p.slice(1)}`
  // Taiwan landline: 0x-xxxxxxx
  if (/^0\d{1,3}\d{6,8}$/.test(p)) return `+886${p.slice(1)}`

  // Vietnam: 0xxxxxxxxx (10 digits) → +840xxxxxxxxx or strip leading 0 → +84xxxxxxxxx
  if (/^0\d{9}$/.test(p)) return `+84${p.slice(1)}`

  // Generic: if looks like a valid international number (10-15 digits)
  if (/^\d{10,15}$/.test(p)) return `+${p}`

  return undefined
}

export type IncomingOrg = {
  name: string
  phoneNormalized?: string
  address?: string
  aiCategory?: string
  /** 無電話的聊天管道名單（Messenger psid／Zalo user id 等）去重用唯一鍵，格式 "平台:id" */
  externalId?: string
  /** 名單來源標記（例如 'zalo_follow'、'messenger_ad'），存進 raw 供前端篩選用 */
  leadSource?: string
  [k: string]: unknown
}

/** 有正規化電話用電話；沒電話但有聊天管道 externalId 用它；否則用 名稱+地址 正規化 */
export function dedupKey(o: IncomingOrg): string {
  if (o.phoneNormalized && o.phoneNormalized.trim()) return 'p:' + o.phoneNormalized.trim()
  if (o.externalId && String(o.externalId).trim()) return 'c:' + String(o.externalId).trim()
  const basis = `${(o.name ?? '').trim().toLowerCase()}|${(o.address ?? '').trim().toLowerCase()}`
  return 'n:' + createHash('sha1').update(basis).digest('hex').slice(0, 16)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

/**
 * 批次寫入名單：新的一次插入；重複的只更新最近時間、出現次數與原始資料，保留 selected／call_status。
 * 回傳新增與重複筆數，以及新增的 dedup_key。
 */
export async function upsertProspectOrgs(db: Db, userId: string, incoming: IncomingOrg[]) {
  const byKey = new Map<string, IncomingOrg>()
  for (const o of incoming) {
    if (!o?.name) continue
    byKey.set(dedupKey(o), o)
  }
  const keys = [...byKey.keys()]
  if (keys.length === 0) return { added: 0, duplicated: 0, addedKeys: [] as string[] }

  const existingMap = new Map<string, { id: string; search_count: number | null; raw: Record<string, unknown> | null }>()
  for (let i = 0; i < keys.length; i += 200) {
    const { data } = await db.from('prospect_orgs')
      .select('id, dedup_key, search_count, raw')
      .eq('user_id', userId)
      .in('dedup_key', keys.slice(i, i + 200))
    for (const e of data ?? []) existingMap.set(e.dedup_key, e)
  }

  const now = new Date().toISOString()
  const inserts: Record<string, unknown>[] = []
  const updates: { id: string; patch: Record<string, unknown> }[] = []
  for (const [key, o] of byKey) {
    const row = {
      user_id: userId,
      dedup_key: key,
      name: o.name,
      phone_normalized: o.phoneNormalized ?? null,
      address: o.address ?? null,
      ai_category: o.aiCategory ?? null,
      last_seen_at: now,
    }
    const prior = existingMap.get(key)
    if (prior) {
      // 合併原始資料：新資料沒有的欄位（例如之前查到的 Email）保留
      const raw = { ...(prior.raw ?? {}), ...Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== '')) }
      updates.push({ id: prior.id, patch: { ...row, raw, search_count: (prior.search_count ?? 1) + 1 } })
    } else {
      inserts.push({ ...row, raw: o, first_seen_at: now })
    }
  }

  for (let i = 0; i < inserts.length; i += 200) {
    const { error } = await db.from('prospect_orgs').insert(inserts.slice(i, i + 200))
    if (error) throw new Error(error.message)
  }
  for (let i = 0; i < updates.length; i += 20) {
    await Promise.all(updates.slice(i, i + 20).map(u => db.from('prospect_orgs').update(u.patch).eq('id', u.id)))
  }
  return {
    added: inserts.length,
    duplicated: updates.length,
    addedKeys: inserts.map(r => r.dedup_key as string),
  }
}
