import { NextRequest, NextResponse } from 'next/server'
import { getUnitContext } from '@/lib/auth/unit-access'

async function getRdUser() {
  const ctx = await getUnitContext('rd')
  if (!ctx.ok) return { user: null, supabase: ctx.admin , status: ctx.status }
  return { user: { id: ctx.ownerId, me: ctx.userId }, supabase: ctx.admin , status: ctx.status }
}

// 日期無效時用現在時間，避免 toISOString 拋錯
function validDate(v: unknown): string {
  const d = v ? new Date(String(v)) : null
  return d && !isNaN(d.getTime()) ? d.toISOString() : new Date().toISOString()
}

export async function POST(req: NextRequest) {
  const { user, supabase , status } = await getRdUser()
  if (!user) return NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status })

  const { rows } = (await req.json()) as { rows?: Record<string, unknown>[] }
  if (!Array.isArray(rows) || rows.length === 0) {
    return NextResponse.json({ error: '沒有可匯入的資料' }, { status: 400 })
  }

  const { data: prof } = await supabase.from('profiles').select('full_name, email').eq('id', user.me).maybeSingle()
  const userName = String(prof?.full_name || prof?.email || '').trim() || '研發同仁'

  const errors: { line: number; reason: string }[] = []
  const toInsert: Record<string, unknown>[] = []

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const line = i + 2
    const title = String(r.title ?? '').trim()
    const summary = String(r.summary ?? r.content ?? r.notes ?? '').trim()

    if (!title && !summary) {
      errors.push({ line, reason: '缺少標題或日誌內容' })
      continue
    }

    toInsert.push({
      owner_id: user.id,
      title: title || '研發記錄',
      summary: summary || title,
      chat_id: null,
      user_id: user.me,
      user_name: userName,
      updated_at: validDate(r.date),
    })
  }

  let inserted = 0
  if (toInsert.length > 0) {
    const { data, error } = await supabase
      .from('rd_logs')
      .insert(toInsert)
      .select('id')
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    inserted = data?.length ?? 0
  }

  return NextResponse.json({ ok: true, inserted, errors })
}
