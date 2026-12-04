import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getArchiveStats, runStorageArchive } from '@/lib/backup/storage-archive'

export const maxDuration = 300

async function assertAdmin() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return 401
  const { data: profile } = await supabase.from('profiles').select('user_type').eq('id', user.id).single()
  return profile?.user_type === 'admin' ? 200 : 403
}

export async function GET() {
  const status = await assertAdmin()
  if (status !== 200) return NextResponse.json({ error: 'Forbidden' }, { status })
  return NextResponse.json(await getArchiveStats())
}

// 立即歸檔：minAgeDays 預設 30；傳 1 代表全部（只略過 24 小時內的新檔）
export async function POST(req: NextRequest) {
  const status = await assertAdmin()
  if (status !== 200) return NextResponse.json({ error: 'Forbidden' }, { status })
  const body = await req.json().catch(() => ({}))
  const minAgeDays = Math.max(1, Number(body?.minAgeDays) || 30)
  const result = await runStorageArchive({ minAgeDays })
  return NextResponse.json(result, { status: result.ok ? 200 : 500 })
}
