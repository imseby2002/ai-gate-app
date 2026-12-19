// 巡檢錄影／照片上傳（客戶端）：直接上傳到 Supabase Storage，繞過 Vercel 4.5MB 的 API 請求上限。
// 流程：/sign 取得簽名上傳網址 → 直接 PUT 到 Storage → /register 存縮圖＋註冊卸載。
import { createClient } from '@/lib/supabase/client'

const BUCKET = 'audit-recordings'

export interface UploadRecordingResult {
  ok: true
  path: string
  url: string
  thumbUrl: string
}

export async function uploadAuditRecording(opts: {
  file: Blob
  filename: string
  kind: 'video' | 'photo'
  store: string
  thumb?: Blob | null
}): Promise<UploadRecordingResult> {
  const ext = (opts.filename.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)

  // 1) 取得簽名上傳網址（伺服器決定 path、驗證門市權限）
  const signRes = await fetch('/api/audit/recordings/sign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ store: opts.store, kind: opts.kind, ext }),
  })
  const sign = await signRes.json().catch(() => ({}))
  if (!signRes.ok || !sign?.token || !sign?.path) {
    throw new Error(sign?.error || `取得上傳網址失敗（${signRes.status}）`)
  }

  // 2) 直接上傳到 Supabase Storage（不經過 Vercel function，無 4.5MB 限制）
  const supabase = createClient()
  const { error: upErr } = await supabase.storage.from(BUCKET).uploadToSignedUrl(
    sign.path, sign.token, opts.file,
    { contentType: opts.file.type || 'application/octet-stream' },
  )
  if (upErr) throw new Error(upErr.message || '上傳失敗')

  // 3) 註冊：存縮圖（小檔，在限制內）、記錄上傳者、排入卸載
  const fd = new FormData()
  fd.append('path', sign.path)
  fd.append('kind', opts.kind)
  fd.append('store', opts.store)
  fd.append('name', opts.filename)
  fd.append('size', String((opts.file as File).size ?? opts.file.size ?? 0))
  if (opts.thumb && opts.thumb.size > 0) fd.append('thumb', opts.thumb, 'thumb.jpg')
  const regRes = await fetch('/api/audit/recordings/register', { method: 'POST', body: fd })
  const reg = await regRes.json().catch(() => ({}))
  if (!regRes.ok || !reg?.ok) throw new Error(reg?.error || `註冊失敗（${regRes.status}）`)

  return { ok: true, path: sign.path, url: reg.url ?? '', thumbUrl: reg.thumbUrl ?? '' }
}
