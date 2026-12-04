// 素材歸檔：把 Storage 中沒被引用的舊檔搬到系統備份連結的 Google Drive（「AI-GATE 素材歸檔」資料夾），
// 記錄於 storage_archive，之後可從素材庫一鍵還原回原路徑（公開網址不變）。
import { createAdminClient } from '@/lib/supabase/admin'
import { refreshAccessToken } from '@/lib/google-drive'
import { BACKUP_SETTINGS_ID } from '@/lib/backup/db-backup'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const ROOT_FOLDER = 'AI-GATE 素材歸檔'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const ARCHIVE_BUCKETS = ['marketing-assets'] as const

async function getDriveToken(): Promise<string> {
  const admin = createAdminClient()
  const { data } = await admin.from('system_backup_settings').select('refresh_token').eq('id', BACKUP_SETTINGS_ID).maybeSingle()
  if (!data?.refresh_token) throw new Error('尚未連結 Google Drive')
  const token = await refreshAccessToken(data.refresh_token)
  if (!token) throw new Error('Google 授權已失效，請重新連結')
  return token
}

async function driveJson(url: string, token: string, init: RequestInit = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } })
  if (!res.ok) throw new Error(`Drive API ${res.status}: ${await res.text()}`)
  return res.status === 204 ? null : res.json()
}

async function findOrCreateFolder(token: string, name: string, parentId?: string): Promise<string> {
  const parent = parentId ? `'${parentId}' in parents` : `'root' in parents`
  const q = `${parent} and name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  const list = await driveJson(`${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`, token)
  if (list?.files?.[0]?.id) return list.files[0].id as string
  const created = await driveJson(`${DRIVE_API}/files?fields=id`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', ...(parentId ? { parents: [parentId] } : {}) }),
  })
  return created.id as string
}

async function uploadToDrive(token: string, folderId: string, name: string, data: Buffer, mimetype: string): Promise<string> {
  const init = await fetch(`${UPLOAD_API}/files?uploadType=resumable&fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimetype,
      'X-Upload-Content-Length': String(data.length),
    },
    body: JSON.stringify({ name, parents: [folderId], mimeType: mimetype }),
  })
  if (!init.ok) throw new Error(`Drive 上傳初始化失敗 ${init.status}: ${await init.text()}`)
  const location = init.headers.get('location')
  if (!location) throw new Error('Drive 上傳初始化未回傳位置')
  const put = await fetch(location, { method: 'PUT', headers: { 'Content-Type': mimetype }, body: new Uint8Array(data) })
  if (!put.ok) throw new Error(`Drive 上傳失敗 ${put.status}: ${await put.text()}`)
  return (await put.json()).id as string
}

export interface ArchiveResult {
  ok: boolean
  archived: number
  sizeMb: number
  failed: number
  remaining: boolean
  error?: string
}

/** 歸檔沒被引用、且建立超過 minAgeDays 天（至少 1 天）的檔案；在時間預算內盡量處理，剩下的下次再跑 */
export async function runStorageArchive(opts: { minAgeDays?: number; budgetMs?: number } = {}): Promise<ArchiveResult> {
  const minAgeDays = opts.minAgeDays ?? 30
  const deadline = Date.now() + (opts.budgetMs ?? 240_000)
  const admin = createAdminClient()
  let archived = 0
  let failed = 0
  let bytes = 0
  let remaining = false
  try {
    const token = await getDriveToken()
    const rootId = await findOrCreateFolder(token, ROOT_FOLDER)
    for (const bucket of ARCHIVE_BUCKETS) {
      const { data: rows, error } = await admin.rpc('storage_archive_candidates', { p_bucket: bucket, p_min_age_days: minAgeDays, p_limit: 500 })
      if (error) throw new Error(`讀取待歸檔清單失敗：${error.message}`)
      const list = (rows ?? []) as { path: string; size: number; mimetype: string | null; created_at: string }[]
      const bucketFolder = list.length ? await findOrCreateFolder(token, bucket, rootId) : ''
      const subFolders = new Map<string, string>()
      for (const f of list) {
        if (Date.now() > deadline) { remaining = true; break }
        try {
          const top = f.path.includes('/') ? f.path.split('/')[0] : ''
          let folderId = bucketFolder
          if (top) {
            if (!subFolders.has(top)) subFolders.set(top, await findOrCreateFolder(token, top, bucketFolder))
            folderId = subFolders.get(top)!
          }
          const { data: blob, error: dlErr } = await admin.storage.from(bucket).download(f.path)
          if (dlErr || !blob) throw new Error(dlErr?.message ?? '下載失敗')
          const buf = Buffer.from(await blob.arrayBuffer())
          const mimetype = f.mimetype || blob.type || 'application/octet-stream'
          const driveId = await uploadToDrive(token, folderId, f.path.split('/').pop() || f.path, buf, mimetype)
          const { error: insErr } = await admin.from('storage_archive').insert({
            bucket, path: f.path, owner_id: UUID_RE.test(top) ? top : null, drive_file_id: driveId,
            size: buf.length, mimetype, file_created_at: f.created_at,
          })
          if (insErr) throw new Error(`寫入歸檔紀錄失敗：${insErr.message}`)
          // Drive 與紀錄都成功後才刪除原檔
          const { error: rmErr } = await admin.storage.from(bucket).remove([f.path])
          if (rmErr) throw new Error(`刪除原檔失敗：${rmErr.message}`)
          archived++
          bytes += buf.length
        } catch (e) {
          failed++
          console.error('[storage-archive]', bucket, f.path, e)
        }
      }
      if (list.length === 500) remaining = true
    }
    return { ok: true, archived, failed, remaining, sizeMb: Math.round(bytes / 1048576) }
  } catch (e) {
    return { ok: false, archived, failed, remaining, sizeMb: Math.round(bytes / 1048576), error: e instanceof Error ? e.message : String(e) }
  }
}

/** 從 Drive 還原到原本的 Storage 路徑 */
export async function restoreArchived(archiveId: string, ownerId?: string): Promise<{ ok: boolean; url?: string; error?: string }> {
  const admin = createAdminClient()
  let q = admin.from('storage_archive').select('*').eq('id', archiveId).is('restored_at', null)
  if (ownerId) q = q.eq('owner_id', ownerId)
  const { data: row } = await q.maybeSingle()
  if (!row) return { ok: false, error: '找不到歸檔檔案' }
  try {
    const token = await getDriveToken()
    const res = await fetch(`${DRIVE_API}/files/${row.drive_file_id}?alt=media`, { headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok) throw new Error(`Drive 下載失敗 ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    const { error: upErr } = await admin.storage.from(row.bucket).upload(row.path, buf, { contentType: row.mimetype ?? undefined, upsert: true })
    if (upErr) throw new Error(`還原上傳失敗：${upErr.message}`)
    await admin.from('storage_archive').update({ restored_at: new Date().toISOString() }).eq('id', row.id)
    const { data: { publicUrl } } = admin.storage.from(row.bucket).getPublicUrl(row.path)
    return { ok: true, url: publicUrl }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function getArchiveStats() {
  const admin = createAdminClient()
  const { data } = await admin.from('storage_archive').select('size, archived_at').is('restored_at', null)
  const rows = (data ?? []) as { size: number; archived_at: string }[]
  return {
    count: rows.length,
    sizeMb: Math.round(rows.reduce((s, r) => s + Number(r.size || 0), 0) / 1048576),
    lastArchivedAt: rows.reduce<string | null>((m, r) => (!m || r.archived_at > m ? r.archived_at : m), null),
  }
}
