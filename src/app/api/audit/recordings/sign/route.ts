import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'crypto'
import { getUnitContextAny, storeAllowed } from '@/lib/auth/unit-access'

const BUCKET = 'audit-recordings'
const KINDS = new Set(['video', 'photo'])

async function ctx() {
  return getUnitContextAny(['audit', 'store'])
}

function sanitizeStore(s: string) {
  return String(s ?? '').trim().replace(/[^\w一-鿿-]/g, '').slice(0, 32)
}

// 取得簽名上傳網址：客戶端用它直接把檔案傳到 Supabase Storage（繞過 Vercel 4.5MB API 上限）。
export async function POST(req: NextRequest) {
  const c = await ctx()
  if (!c.ok) return NextResponse.json({ error: c.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: c.status })

  const b = await req.json().catch(() => ({}))
  const kind = KINDS.has(String(b.kind)) ? String(b.kind) : 'video'
  const rawStore = String(b.store ?? '').trim()
  if (!storeAllowed(c, rawStore)) return NextResponse.json({ error: '無此門市權限' }, { status: 403 })

  const store = sanitizeStore(rawStore) || 'unknown'
  const ext = String(b.ext ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)
  const path = `${c.ownerId}/${store}/${kind}-${randomUUID()}${ext ? '.' + ext : ''}`

  await c.admin.storage.createBucket(BUCKET, { public: false }).catch(() => {})

  const { data, error } = await c.admin.storage.from(BUCKET).createSignedUploadUrl(path)
  if (error || !data) return NextResponse.json({ error: error?.message || '無法建立上傳網址' }, { status: 500 })

  return NextResponse.json({ path, token: data.token, signedUrl: data.signedUrl })
}
