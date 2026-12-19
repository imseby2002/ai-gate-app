import { NextRequest, NextResponse } from 'next/server'
import { getUnitContextAny } from '@/lib/auth/unit-access'
import { registerOffload } from '@/lib/backup/storage-offload'

const BUCKET = 'audit-recordings'
const MAX_THUMB = 2 * 1024 * 1024
const KINDS = new Set(['video', 'photo'])

async function ctx() {
  return getUnitContextAny(['audit', 'store'])
}

// 直接上傳到 Storage 後呼叫：存縮圖、記錄上傳者、排入卸載，回傳觀看網址。
export async function POST(req: NextRequest) {
  const c = await ctx()
  if (!c.ok) return NextResponse.json({ error: c.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: c.status })

  const form = await req.formData().catch(() => null)
  if (!form) return NextResponse.json({ error: '格式錯誤' }, { status: 400 })

  const path = String(form.get('path') ?? '').trim()
  if (!path || path.includes('..') || !path.startsWith(`${c.ownerId}/`)) {
    return NextResponse.json({ error: '不合法的 path' }, { status: 403 })
  }
  // 門市範圍：對綁定門市的帳號比對 path 內的門市段（已清洗）
  const pathStore = path.split('/')[1] ?? ''
  if (c.storeCodes) {
    const allowed = c.storeCodes.map(s => String(s).trim().replace(/[^\w一-鿿-]/g, '').slice(0, 32))
    if (!allowed.includes(pathStore)) return NextResponse.json({ error: '無此門市權限' }, { status: 403 })
  }

  const kind = KINDS.has(String(form.get('kind'))) ? String(form.get('kind')) : 'video'
  const size = Math.max(0, parseInt(String(form.get('size') ?? '0'), 10) || 0)
  const mimetype = kind === 'photo' ? 'image/jpeg' : 'video/mp4'

  // 確認檔案確實已上傳（避免註冊不存在的 path）
  const prefix = path.substring(0, path.lastIndexOf('/'))
  const fname = path.split('/').pop() ?? ''
  const { data: listed } = await c.admin.storage.from(BUCKET).list(prefix, { search: fname, limit: 1 })
  if (!listed?.some(f => f.name === fname)) {
    return NextResponse.json({ error: '找不到已上傳檔案' }, { status: 404 })
  }

  // 縮圖
  let thumbPath: string | null = null
  const thumb = form.get('thumb')
  if (thumb instanceof File && thumb.size > 0 && thumb.size <= MAX_THUMB) {
    thumbPath = `${path.replace(/\.[^./]+$/, '')}.thumb.jpg`
    const tbuf = Buffer.from(await thumb.arrayBuffer())
    const { error: tErr } = await c.admin.storage.from(BUCKET)
      .upload(thumbPath, tbuf, { contentType: 'image/jpeg', upsert: true })
    if (tErr) thumbPath = null
  }

  // 上傳者
  const { data: uploader } = await c.admin.from('profiles')
    .select('full_name, email').eq('id', c.userId).maybeSingle()
  const uploaderName = (uploader?.full_name || uploader?.email || '').toString().slice(0, 120) || null

  await registerOffload({
    bucket: BUCKET, path, ownerId: c.ownerId, kind,
    size, mimetype,
    thumbBucket: BUCKET, thumbPath,
    uploadedBy: c.userId, uploaderName,
  })

  const { data: signed } = await c.admin.storage.from(BUCKET).createSignedUrl(path, 3600)
  const thumbUrl = thumbPath ? (await c.admin.storage.from(BUCKET).createSignedUrl(thumbPath, 3600)).data?.signedUrl ?? '' : ''

  return NextResponse.json({ ok: true, path, kind, url: signed?.signedUrl ?? '', thumbUrl })
}
