/**
 * GET /api/marketing/cs-forms/[id]/submissions — 這張表單的提交紀錄（不分來源：公開頁面／CS 對話）
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getBnbContext } from '@/lib/bnb/context'
import { createAdminClient } from '@/lib/supabase/admin'

type Params = { params: Promise<{ id: string }> }

export async function GET(req: NextRequest, { params }: Params) {
  const { id } = await params
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase, 'cs')
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // 確認表單屬於這個商家，避免用別人的 form id 偷看提交紀錄
  const { data: form } = await supabase
    .from('cs_forms').select('id').eq('id', id).eq('user_id', ctx.ownerId).maybeSingle()
  if (!form) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const limit = Math.min(parseInt(req.nextUrl.searchParams.get('limit') ?? '100'), 500)
  const { data, error } = await supabase
    .from('cs_form_submissions')
    .select('*')
    .eq('form_id', id)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ submissions: data ?? [] })
}

/**
 * PATCH /api/marketing/cs-forms/[id]/submissions  body: { ids: string[], closed: boolean }
 * 勾選的提交紀錄結案（例如賞鯨與船公司結帳完成）或改回未結案
 */
export async function PATCH(req: NextRequest, { params }: Params) {
  const { id } = await params
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase, 'cs')
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: form } = await supabase
    .from('cs_forms').select('id').eq('id', id).eq('user_id', ctx.ownerId).maybeSingle()
  if (!form) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const body = await req.json().catch(() => ({}))
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter(Boolean).slice(0, 500)
  if (!ids.length) return NextResponse.json({ error: '請先勾選紀錄' }, { status: 400 })
  const closed_at = body.closed ? new Date().toISOString() : null
  // 提交紀錄只有 SELECT 的 RLS；上面已確認表單屬於這個商家，更新用 service client 並鎖定 form_id
  const { error } = await createAdminClient()
    .from('cs_form_submissions').update({ closed_at }).eq('form_id', id).in('id', ids)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ closed_at })
}
