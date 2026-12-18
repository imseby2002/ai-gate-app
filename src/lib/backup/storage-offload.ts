// 上傳即時卸載：把剛上傳到 Supabase storage 的檔案盡快搬到系統 Google Drive，Supabase 只留縮圖。
// 由 /api/cron/storage-offload 每分鐘觸發。觀看時由各業務的 stream API 代理 Drive 內容。
import { createAdminClient } from '@/lib/supabase/admin'
import { getSystemDriveToken, findOrCreateFolder, uploadToDrive } from '@/lib/backup/drive-fs'

const ROOT_FOLDER = 'AI-GATE 系統存檔'
const MAX_ATTEMPTS = 5

/**
 * 依年齡登記某 bucket 中超過 minAgeDays 天的檔案為待卸載（例：客服圖片 cs-media 30 天後搬 Drive）。
 * 透過 storage_offload_candidates RPC 取得尚未登記的舊檔，插入 pending 列，由每分鐘 cron 處理。
 */
export async function registerAgedOffload(opts: {
  bucket: string; minAgeDays: number; limit?: number
}): Promise<{ registered: number; error?: string }> {
  const admin = createAdminClient()
  const { data, error } = await admin.rpc('storage_offload_candidates', {
    p_bucket: opts.bucket, p_min_age_days: opts.minAgeDays, p_limit: opts.limit ?? 200,
  })
  if (error) return { registered: 0, error: error.message }
  const cands = (data ?? []) as { path: string; size: number; mimetype: string | null }[]
  if (cands.length === 0) return { registered: 0 }
  const UUID_HEAD = /^[0-9a-f]{8}-[0-9a-f]{4}-/i
  const rows = cands.map(c => {
    const top = c.path.includes('/') ? c.path.split('/')[0] : ''
    return {
      bucket: opts.bucket,
      path: c.path,
      owner_id: UUID_HEAD.test(top) ? top : null,
      kind: (c.mimetype || '').startsWith('image/') ? 'photo'
          : (c.mimetype || '').startsWith('video/') ? 'video' : 'other',
      size: c.size ?? 0,
      mimetype: c.mimetype,
      status: 'pending',
    }
  })
  const { error: insErr } = await admin.from('storage_offload').upsert(rows, { onConflict: 'bucket,path' })
  if (insErr) return { registered: 0, error: insErr.message }
  return { registered: rows.length }
}

/** 註冊一筆待卸載檔案（上傳 API 成功寫入 Supabase 後呼叫）。失敗不拋錯，不影響上傳回應。 */
export async function registerOffload(row: {
  bucket: string
  path: string
  ownerId?: string | null
  kind?: string | null
  size?: number | null
  mimetype?: string | null
  thumbBucket?: string | null
  thumbPath?: string | null
  uploadedBy?: string | null
  uploaderName?: string | null
}): Promise<void> {
  try {
    const admin = createAdminClient()
    await admin.from('storage_offload').upsert({
      bucket: row.bucket,
      path: row.path,
      owner_id: row.ownerId ?? null,
      kind: row.kind ?? null,
      size: row.size ?? 0,
      mimetype: row.mimetype ?? null,
      thumb_bucket: row.thumbBucket ?? null,
      thumb_path: row.thumbPath ?? null,
      uploaded_by: row.uploadedBy ?? null,
      uploader_name: row.uploaderName ?? null,
      status: 'pending',
    }, { onConflict: 'bucket,path' })
  } catch (e) {
    console.error('[storage-offload] register', row.bucket, row.path, e)
  }
}

export interface OffloadResult {
  ok: boolean
  moved: number
  failed: number
  sizeMb: number
  remaining: boolean
  error?: string
}

/** 處理待卸載清單：下載原檔 → 傳 Drive → 刪原檔（保留縮圖）。在時間預算內盡量處理。 */
export async function runStorageOffload(opts: { budgetMs?: number; limit?: number } = {}): Promise<OffloadResult> {
  const deadline = Date.now() + (opts.budgetMs ?? 55_000)
  const limit = opts.limit ?? 50
  const admin = createAdminClient()
  let moved = 0
  let failed = 0
  let bytes = 0
  let remaining = false

  const { data: rows, error } = await admin
    .from('storage_offload')
    .select('*')
    .eq('status', 'pending')
    .lt('attempts', MAX_ATTEMPTS)
    .order('created_at', { ascending: true })
    .limit(limit)
  if (error) return { ok: false, moved, failed, sizeMb: 0, remaining: false, error: error.message }
  const list = (rows ?? []) as Array<{
    id: string; bucket: string; path: string; owner_id: string | null
    size: number; mimetype: string | null; attempts: number
    kind: string | null; thumb_path: string | null; thumb_bucket: string | null
  }>
  if (list.length === 0) return { ok: true, moved, failed, sizeMb: 0, remaining: false }

  let token: string
  try {
    token = await getSystemDriveToken()
  } catch (e) {
    return { ok: false, moved, failed, sizeMb: 0, remaining: true, error: e instanceof Error ? e.message : String(e) }
  }

  const rootId = await findOrCreateFolder(token, ROOT_FOLDER)
  const bucketFolders = new Map<string, string>()
  const subFolders = new Map<string, string>()

  for (const f of list) {
    if (Date.now() > deadline) { remaining = true; break }
    try {
      if (!bucketFolders.has(f.bucket)) bucketFolders.set(f.bucket, await findOrCreateFolder(token, f.bucket, rootId))
      let folderId = bucketFolders.get(f.bucket)!
      const top = f.path.includes('/') ? f.path.split('/')[0] : ''
      if (top) {
        const key = `${f.bucket}/${top}`
        if (!subFolders.has(key)) subFolders.set(key, await findOrCreateFolder(token, top, folderId))
        folderId = subFolders.get(key)!
      }

      const { data: blob, error: dlErr } = await admin.storage.from(f.bucket).download(f.path)
      if (dlErr || !blob) throw new Error(dlErr?.message ?? '下載原檔失敗')
      const buf = Buffer.from(await blob.arrayBuffer())
      const mimetype = f.mimetype || blob.type || 'application/octet-stream'

      // 圖片若尚無縮圖，用 Supabase 影像轉換產一張小縮圖留在原 bucket（刪原檔前）。
      // 轉換功能未啟用時靜默跳過，改由串流代理提供原圖。
      let thumbPath = f.thumb_path
      if (!thumbPath && mimetype.startsWith('image/')) {
        try {
          const { data: tSigned } = await admin.storage.from(f.bucket)
            .createSignedUrl(f.path, 120, { transform: { width: 400, height: 400, resize: 'contain' } })
          if (tSigned?.signedUrl) {
            const tRes = await fetch(tSigned.signedUrl)
            if (tRes.ok) {
              const tBuf = Buffer.from(await tRes.arrayBuffer())
              const tPath = `${f.path}.thumb.jpg`
              const { error: tErr } = await admin.storage.from(f.bucket)
                .upload(tPath, tBuf, { contentType: 'image/jpeg', upsert: true })
              if (!tErr) thumbPath = tPath
            }
          }
        } catch { /* 轉換不可用，略過縮圖 */ }
      }
      const driveId = await uploadToDrive(token, folderId, f.path.split('/').pop() || f.path, buf, mimetype)

      // Drive 成功後，先記錄 drive_file_id 再刪原檔，避免兩邊都遺失
      const { error: updErr } = await admin.from('storage_offload')
        .update({
          drive_file_id: driveId, status: 'done', offloaded_at: new Date().toISOString(), error: null,
          ...(thumbPath && thumbPath !== f.thumb_path ? { thumb_path: thumbPath, thumb_bucket: f.thumb_bucket || f.bucket } : {}),
        })
        .eq('id', f.id)
      if (updErr) throw new Error(`更新卸載紀錄失敗：${updErr.message}`)

      const { error: rmErr } = await admin.storage.from(f.bucket).remove([f.path])
      if (rmErr) console.error('[storage-offload] 原檔刪除失敗（已在 Drive）', f.bucket, f.path, rmErr.message)

      moved++
      bytes += buf.length
    } catch (e) {
      failed++
      const msg = e instanceof Error ? e.message : String(e)
      const attempts = f.attempts + 1
      await admin.from('storage_offload')
        .update({ attempts, error: msg, status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending' })
        .eq('id', f.id)
      console.error('[storage-offload]', f.bucket, f.path, msg)
    }
  }

  if (list.length === limit) remaining = true
  return { ok: true, moved, failed, remaining, sizeMb: Math.round(bytes / 1048576) }
}
