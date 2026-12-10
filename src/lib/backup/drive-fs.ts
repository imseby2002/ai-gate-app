// 系統級 Google Drive 檔案操作（共用）：沿用備份連結的系統授權（system_backup_settings，scope drive.file，
// 只能存取本系統建立的檔案，不需 service account）。供 storage-offload 等模組上傳／下載／建資料夾使用。
import { createAdminClient } from '@/lib/supabase/admin'
import { refreshAccessToken } from '@/lib/google-drive'
import { BACKUP_SETTINGS_ID } from '@/lib/backup/db-backup'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'

/** 取得系統 Drive 的有效 access token（用備份連結的 refresh_token） */
export async function getSystemDriveToken(): Promise<string> {
  const admin = createAdminClient()
  const { data } = await admin
    .from('system_backup_settings')
    .select('refresh_token')
    .eq('id', BACKUP_SETTINGS_ID)
    .maybeSingle()
  if (!data?.refresh_token) throw new Error('尚未連結 Google Drive（系統備份設定）')
  const token = await refreshAccessToken(data.refresh_token)
  if (!token) throw new Error('Google 授權已失效，請至系統設定重新連結 Drive')
  return token
}

async function driveJson(url: string, token: string, init: RequestInit = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } })
  if (!res.ok) throw new Error(`Drive API ${res.status}: ${await res.text()}`)
  return res.status === 204 ? null : res.json()
}

/** 找或建立資料夾，回傳 id */
export async function findOrCreateFolder(token: string, name: string, parentId?: string): Promise<string> {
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

/** 以 resumable 方式上傳檔案到指定資料夾，回傳 Drive 檔案 id */
export async function uploadToDrive(token: string, folderId: string, name: string, data: Buffer, mimetype: string): Promise<string> {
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

/** 串流下載 Drive 檔案內容（可帶 Range，支援影片拖曳播放）。回傳原始 fetch Response。 */
export async function fetchDriveMedia(token: string, fileId: string, range?: string | null): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
  if (range) headers['Range'] = range
  return fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, { headers })
}

/** 刪除 Drive 檔案（放進垃圾桶前的硬刪除；還原用不到時可用） */
export async function deleteDriveFile(token: string, fileId: string): Promise<void> {
  await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
}
