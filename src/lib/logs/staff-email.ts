import type { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>

/** 依日誌的 userId 補上登入帳號（email），讓日誌同時顯示員工姓名與帳號 */
export async function attachStaffEmail<T extends { userId?: string | null; staffEmail?: string | null }>(admin: Admin, items: T[]): Promise<void> {
  const ids = [...new Set(items.map(i => i.userId).filter((x): x is string => !!x))]
  if (!ids.length) return
  const { data } = await admin.from('profiles').select('id, email').in('id', ids)
  const m = new Map((data ?? []).map(r => [r.id as string, String(r.email ?? '').trim()]))
  for (const i of items) if (i.userId) i.staffEmail = m.get(i.userId) || null
}
