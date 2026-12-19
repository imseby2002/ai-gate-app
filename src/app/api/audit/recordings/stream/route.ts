import { NextRequest, NextResponse } from 'next/server'
import { getUnitContextAny } from '@/lib/auth/unit-access'
import { getSystemDriveToken, fetchDriveMedia } from '@/lib/backup/drive-fs'

export const maxDuration = 60

// 代理串流已搬到 Google Drive 的巡檢檔案（依 owner 驗證，支援 Range 影片拖曳）
export async function GET(req: NextRequest) {
  const c = await getUnitContextAny(['audit', 'store'])
  if (!c.ok) return NextResponse.json({ error: c.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: c.status })

  const id = new URL(req.url).searchParams.get('id')?.trim()
  if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })

  const { data: row } = await c.admin.from('storage_offload')
    .select('drive_file_id, mimetype, owner_id')
    .eq('id', id)
    .eq('bucket', 'audit-recordings')
    .eq('owner_id', c.ownerId)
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
  if (!headers.has('accept-ranges')) headers.set('accept-ranges', 'bytes')

  return new NextResponse(driveRes.body, { status: driveRes.status, headers })
}
