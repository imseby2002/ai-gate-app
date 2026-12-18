import type { SupabaseClient } from '@supabase/supabase-js'

export const LOG_BUCKET = 'log-files'
export const LOG_FILE_MAX = 50 * 1024 * 1024

export interface LogAttachment { path: string; name: string; type: string; size: number; url?: string }

// 只接受本公司路徑下的檔案，避免引用別人的檔案
export function cleanAttachments(raw: unknown, prefix: string): LogAttachment[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
    .map(a => ({
      path: String(a.path ?? ''),
      name: String(a.name ?? 'file').slice(0, 200),
      type: String(a.type ?? '').slice(0, 100),
      size: Math.max(0, Number(a.size) || 0),
    }))
    .filter(a => a.path.startsWith(prefix) && !a.path.includes('..'))
    .slice(0, 20)
}

// 為附件產生 1 小時有效的下載網址
export async function signAttachments(admin: SupabaseClient, list: LogAttachment[][]): Promise<void> {
  const paths = Array.from(new Set(list.flat().map(a => a.path).filter(Boolean)))
  if (!paths.length) return
  const { data } = await admin.storage.from(LOG_BUCKET).createSignedUrls(paths, 3600)
  const map = new Map((data ?? []).filter(d => d.signedUrl).map(d => [d.path, d.signedUrl]))
  for (const arr of list) for (const a of arr) a.url = map.get(a.path) ?? undefined
}

// 刪除日誌時一併移除不再使用的附件
export async function removeAttachments(admin: SupabaseClient, paths: string[]): Promise<void> {
  if (paths.length) await admin.storage.from(LOG_BUCKET).remove(paths).catch(() => {})
}
