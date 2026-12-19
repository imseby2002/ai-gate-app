/**
 * GET /api/marketing/cs-media?path=...
 * 代理串流已卸載到 Google Drive 的客服圖片（依商家 owner 驗證）。
 * 僅客服收件匣登入者可讀自己商家資料夾裡的圖。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient, createAdminClient } from '@/lib/supabase/server'
import { getBnbContext } from '@/lib/bnb/context'
import { getSystemDriveToken, fetchDriveMedia } from '@/lib/backup/drive-fs'

export const maxDuration = 60

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase, 'cs')
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const path = new URL(req.url).searchParams.get('path')?.trim()
  if (!path) return NextResponse.json({ error: 'path required' }, { status: 400 })
  // 只能存取自己商家資料夾（路徑開頭為 ownerId）
  if (!path.startsWith(`${ctx.ownerId}/`)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const admin = await createAdminClient()
  const { data: row } = await admin.from('storage_offload')
    .select('drive_file_id, mimetype')
    .eq('bucket', 'cs-media')
    .eq('path', path)
    .maybeSingle()
  if (!row?.drive_file_id) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const token = await getSystemDriveToken()
  const driveRes = await fetchDriveMedia(token, row.drive_file_id, req.headers.get('range'))
  if (!driveRes.ok && driveRes.status !== 206) {
    return NextResponse.json({ error: `Drive ${driveRes.status}` }, { status: 502 })
  }

  const headers = new Headers()
  headers.set('Content-Type', row.mimetype || driveRes.headers.get('content-type') || 'application/octet-stream')
  for (const h of ['content-length', 'content-range', 'accept-ranges', 'cache-control']) {
    const v = driveRes.headers.get(h)
    if (v) headers.set(h, v)
  }
  if (!headers.has('cache-control')) headers.set('cache-control', 'private, max-age=3600')

  return new NextResponse(driveRes.body, { status: driveRes.status, headers })
}
