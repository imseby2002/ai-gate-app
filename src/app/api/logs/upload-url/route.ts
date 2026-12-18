import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { getUnitContext } from '@/lib/auth/unit-access'
import { marketingCompany } from '@/lib/marketing/company'
import { createAdminClient } from '@/lib/supabase/admin'
import { LOG_BUCKET, LOG_FILE_MAX } from '@/lib/logs/attachments'

// POST /api/logs/upload-url { scope: 'rd' | 'marketing', name, size } → 直接上傳 Storage 的簽章網址
export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => ({}))
  const scope = b?.scope === 'marketing' ? 'marketing' : b?.scope === 'rd' ? 'rd' : ''
  if (!scope) return NextResponse.json({ error: 'scope required' }, { status: 400 })

  let ownerId = ''
  if (scope === 'rd') {
    const ctx = await getUnitContext('rd')
    if (!ctx.ok) return NextResponse.json({ error: ctx.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: ctx.status })
    ownerId = ctx.ownerId
  } else {
    const c = await marketingCompany()
    if (!c) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    ownerId = c.ownerId
  }

  const size = Number(b?.size) || 0
  if (size <= 0 || size > LOG_FILE_MAX) return NextResponse.json({ error: '檔案需小於 50MB' }, { status: 400 })
  const name = String(b?.name ?? 'file')
  const ext = (name.match(/\.([A-Za-z0-9]{1,8})$/)?.[1] ?? 'bin').toLowerCase()
  const path = `${scope}/${ownerId}/${crypto.randomUUID()}.${ext}`
  const { data, error } = await createAdminClient().storage.from(LOG_BUCKET).createSignedUploadUrl(path)
  if (error || !data) return NextResponse.json({ error: error?.message ?? 'failed' }, { status: 500 })
  return NextResponse.json({ path: data.path, token: data.token })
}
