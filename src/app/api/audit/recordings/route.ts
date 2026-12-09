import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'crypto'
import { getUnitContextAny } from '@/lib/auth/unit-access'

const BUCKET = 'audit-recordings'
const MAX_SIZE = 500 * 1024 * 1024 // 影片上限 500MB
const KINDS = new Set(['video', 'photo'])

async function ctx() {
  return getUnitContextAny(['audit', 'store'])
}

// 上傳巡檢錄影／照片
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
  const path = `${c.ownerId}/${store}/${kind}-${randomUUID()}${ext ? '.' + ext : ''}`

  await c.admin.storage.createBucket(BUCKET, { public: false }).catch(() => {})

  const buf = Buffer.from(await file.arrayBuffer())
  const { error: upErr } = await c.admin.storage.from(BUCKET)
    .upload(path, buf, { contentType: file.type || 'application/octet-stream', upsert: false })
  if (upErr) return NextResponse.json({ error: upErr.message }, { status: 500 })

  const { data: signed } = await c.admin.storage.from(BUCKET).createSignedUrl(path, 3600)

  return NextResponse.json({
    ok: true,
    path,
    kind,
    store,
    size: file.size,
    name: file.name,
    url: signed?.signedUrl ?? '',
  })
}

// 列出某門市已上傳的巡檢錄影／照片
export async function GET(req: NextRequest) {
  const c = await ctx()
  if (!c.ok) return NextResponse.json({ error: c.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: c.status })

  const { searchParams } = new URL(req.url)
  const store = String(searchParams.get('store') ?? '').trim().replace(/[^\w一-鿿-]/g, '').slice(0, 32)
  const prefix = store ? `${c.ownerId}/${store}` : `${c.ownerId}`

  await c.admin.storage.createBucket(BUCKET, { public: false }).catch(() => {})
  const { data, error } = await c.admin.storage.from(BUCKET).list(prefix, {
    limit: 100, sortBy: { column: 'created_at', order: 'desc' },
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const files = await Promise.all((data ?? []).filter(f => f.id).map(async f => {
    const full = `${prefix}/${f.name}`
    const { data: signed } = await c.admin.storage.from(BUCKET).createSignedUrl(full, 3600)
    return { name: f.name, path: full, created_at: f.created_at, url: signed?.signedUrl ?? '' }
  }))
  return NextResponse.json({ files })
}
