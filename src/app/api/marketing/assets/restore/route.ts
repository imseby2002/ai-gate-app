import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { restoreArchived } from '@/lib/backup/storage-archive'

export const maxDuration = 60

// 把已歸檔到 Google Drive 的素材還原回原路徑（只能還原自己的）
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { archiveId } = await req.json().catch(() => ({}))
  if (!archiveId) return NextResponse.json({ error: 'archiveId required' }, { status: 400 })
  const result = await restoreArchived(String(archiveId), user.id)
  return NextResponse.json(result, { status: result.ok ? 200 : 400 })
}
