import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'crypto'
import { getUnitContextAny } from '@/lib/auth/unit-access'
import { registerOffload } from '@/lib/backup/storage-offload'

const BUCKET = 'audit-recordings'
const MAX_SIZE = 500 * 1024 * 1024 // 影片上限 500MB
const MAX_THUMB = 2 * 1024 * 1024 // 縮圖上限 2MB
const KINDS = new Set(['video', 'photo'])

async function ctx() {
  return getUnitContextAny(['audit', 'store'])
}

// 上傳巡檢錄影／照片（上傳後由 cron 盡快搬到 Google Drive，Supabase 只留縮圖）
export async function POST(req: NextRequest) {
  const c = await ctx()
  if (!c.ok) return NextResponse.json({ error: c.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: c.status })

  const form = await req.formData().catch(() => null)
  if (!form) return NextResponse.json({ error: '格式錯誤' }, { status: 400 })

  const file = form.get('file')
  if (!(file instanceof File) || file.size === 0) {
    return NextResponse.json({ error: '缺少檔案' }, { status: 400 })
  }
  if (file.size > MAX_SIZE) {
    return NextResponse.json({ error: '檔案超過 500MB' }, { status: 400 })
  }

  const kind = KINDS.has(String(form.get('kind'))) ? String(form.get('kind')) : 'video'
  const store = String(form.get('store') ?? '').trim().replace(/[^\w一-鿿-]/g, '').slice(0, 32) || 'unknown'
  const ext = (file.name.split('.').pop() ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)
  const base = `${c.ownerId}/${store}/${kind}-${randomUUID()}`
  const path = `${base}${ext ? '.' + ext : ''}`

  await c.admin.storage.createBucket(BUCKET, { public: false }).catch(() => {})

  const buf = Buffer.from(await file.arrayBuffer())
  const { error: upErr } = await c.admin.storage.from(BUCKET)
    .upload(path, buf, { contentType: file.type || 'application/octet-stream', upsert: false })
  if (upErr) return NextResponse.json({ error: upErr.message }, { status: 500 })

  // 縮圖（客戶端產生的封面／縮圖，影片卸載後仍保留在 Supabase 供預覽）
  let thumbPath: string | null = null
  const thumb = form.get('thumb')
  if (thumb instanceof File && thumb.size > 0 && thumb.size <= MAX_THUMB) {
    thumbPath = `${base}.thumb.jpg`
    const tbuf = Buffer.from(await thumb.arrayBuffer())
    const { error: tErr } = await c.admin.storage.from(BUCKET)
      .upload(thumbPath, tbuf, { contentType: 'image/jpeg', upsert: true })
    if (tErr) thumbPath = null
  }

  // 註冊卸載（搬到 Drive）。失敗不影響上傳回應。
  await registerOffload({
    bucket: BUCKET, path, ownerId: c.ownerId, kind,
    size: file.size, mimetype: file.type || 'application/octet-stream',
    thumbBucket: BUCKET, thumbPath,
  })

  const { data: signed } = await c.admin.storage.from(BUCKET).createSignedUrl(path, 3600)
  const thumbUrl = thumbPath ? (await c.admin.storage.from(BUCKET).createSignedUrl(thumbPath, 3600)).data?.signedUrl ?? '' : ''

  return NextResponse.json({
    ok: true,
    path,
    kind,
    store,
    size: file.size,
    name: file.name,
    url: signed?.signedUrl ?? '',
    thumbUrl,
  })
}

// 列出某門市已上傳的巡檢錄影／照片（含已搬到 Drive 的，url 指向串流代理）
export async function GET(req: NextRequest) {
  const c = await ctx()
  if (!c.ok) return NextResponse.json({ error: c.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: c.status })

  const { searchParams } = new URL(req.url)
  const store = String(searchParams.get('store') ?? '').trim().replace(/[^\w一-鿿-]/g, '').slice(0, 32)
  const prefix = store ? `${c.ownerId}/${store}` : `${c.ownerId}`

  await c.admin.storage.createBucket(BUCKET, { public: false }).catch(() => {})

  // 卸載紀錄（含已搬 Drive 與待搬）
  const { data: offRows } = await c.admin.from('storage_offload')
    .select('id, path, kind, drive_file_id, thumb_path, status, created_at')
    .eq('bucket', BUCKET)
    .eq('owner_id', c.ownerId)
    .like('path', `${prefix}%`)
  const offByPath = new Map((offRows ?? []).map(r => [r.path as string, r]))

  // 仍在 Supabase 的原檔
  const { data: stored, error } = await c.admin.storage.from(BUCKET).list(prefix, {
    limit: 200, sortBy: { column: 'created_at', order: 'desc' },
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const signThumb = async (p?: string | null) =>
    p ? (await c.admin.storage.from(BUCKET).createSignedUrl(p, 3600)).data?.signedUrl ?? '' : ''

  const files: Array<{ name: string; path: string; created_at?: string; url: string; thumbUrl: string; kind?: string; offloaded: boolean }> = []
  const seen = new Set<string>()

  for (const f of (stored ?? []).filter(f => f.id)) {
    const full = `${prefix}/${f.name}`
    if (full.endsWith('.thumb.jpg')) continue
    seen.add(full)
    const off = offByPath.get(full)
    const { data: signed } = await c.admin.storage.from(BUCKET).createSignedUrl(full, 3600)
    files.push({
      name: f.name, path: full, created_at: f.created_at,
      url: signed?.signedUrl ?? '',
      thumbUrl: await signThumb(off?.thumb_path),
      kind: off?.kind ?? undefined,
      offloaded: false,
    })
  }

  // 已搬到 Drive（原檔已不在 storage）
  for (const r of (offRows ?? [])) {
    if (!r.drive_file_id || seen.has(r.path as string)) continue
    files.push({
      name: (r.path as string).split('/').pop() ?? (r.path as string),
      path: r.path as string, created_at: r.created_at as string,
      url: `/api/audit/recordings/stream?id=${r.id}`,
      thumbUrl: await signThumb(r.thumb_path as string | null),
      kind: (r.kind as string) ?? undefined,
      offloaded: true,
    })
  }

  files.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
  return NextResponse.json({ files })
}
