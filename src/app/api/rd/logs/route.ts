import { getUnitContext } from '@/lib/auth/unit-access'
import { NextRequest, NextResponse } from 'next/server'
import { attachStaffEmail } from '@/lib/logs/staff-email'
import { summarizeChat } from '@/lib/rd/summarize'
import { cleanAttachments, signAttachments, removeAttachments, stampAttachments, type LogAttachment } from '@/lib/logs/attachments'

export const maxDuration = 60

const s = (v: unknown) => String(v ?? '').trim()

export interface RdLogItem {
  id: string
  type: 'manual' | 'chat' | 'event'
  category: 'manual' | 'ai_chat' | 'recipe' | 'experiment' | 'sensory' | 'knowledge'
  title: string
  summary: string
  staff: string
  staffEmail?: string | null
  userId?: string | null
  editable: boolean
  attachments?: LogAttachment[]
  ai_analysis?: string | null
  ai_analyzed_at?: string | null
  ai_analyzed_by?: string | null
  translations?: Record<string, { title: string; summary: string; src: string }>
  created_at: string
  updated_at?: string
}

async function nameOf(ctx: Awaited<ReturnType<typeof getUnitContext>>, id: string) {
  const { data } = await ctx.admin.from('profiles').select('full_name, email').eq('id', id).maybeSingle()
  return String(data?.full_name || data?.email || '').trim() || '研發同仁'
}

// GET /api/rd/logs?days=30 → 手動日誌、AI 討論摘要、研發事件（配方、實驗、感官評測、知識庫）
export async function GET(req: NextRequest) {
  const ctx = await getUnitContext('rd')
  if (!ctx.ok) return NextResponse.json({ error: ctx.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: ctx.status })
  const db = ctx.admin
  const days = Math.min(365, Math.max(1, Number(new URL(req.url).searchParams.get('days')) || 30))
  const since = new Date(Date.now() - days * 86400_000).toISOString()

  const [logsRes, recipesRes, expRes, sensRes, knowRes] = await Promise.all([
    db.from('rd_logs').select('id, chat_id, user_id, user_name, title, summary, attachments, ai_analysis, ai_analyzed_at, ai_analyzed_by, translations, created_at, updated_at')
      .eq('owner_id', ctx.ownerId).gte('updated_at', since).order('updated_at', { ascending: false }).limit(300),
    db.from('rd_recipes').select('id, name, category, cup_size, source, created_at, updated_at')
      .eq('owner_id', ctx.ownerId).gte('updated_at', since).order('updated_at', { ascending: false }).limit(200),
    db.from('rd_experiments').select('id, code, product_name, objective, conclusion, rating, status, created_at, updated_at')
      .eq('owner_id', ctx.ownerId).gte('updated_at', since).order('updated_at', { ascending: false }).limit(200),
    db.from('rd_sensory_evaluations').select('id, sample_name, tester_name, overall, comments, created_at')
      .eq('owner_id', ctx.ownerId).gte('created_at', since).order('created_at', { ascending: false }).limit(200),
    db.from('rd_knowledge').select('id, kind, title, created_at')
      .eq('owner_id', ctx.ownerId).gte('created_at', since).order('created_at', { ascending: false }).limit(100),
  ])

  const items: RdLogItem[] = []
  for (const l of logsRes.data ?? []) {
    const isChat = !!l.chat_id
    items.push({
      id: l.id,
      type: isChat ? 'chat' : 'manual',
      category: isChat ? 'ai_chat' : 'manual',
      title: l.title || (isChat ? '研發 AI 討論' : '研發日誌'),
      summary: l.summary,
      staff: l.user_name || (isChat ? '研發討論 AI' : '研發同仁'),
      userId: l.user_id,
      editable: !isChat && (ctx.isAdmin || !l.user_id || l.user_id === ctx.userId),
      attachments: cleanAttachments(l.attachments, ''),
      ai_analysis: l.ai_analysis, ai_analyzed_at: l.ai_analyzed_at, ai_analyzed_by: l.ai_analyzed_by,
      translations: l.translations ?? {},
      created_at: isChat ? l.updated_at : l.created_at,
      updated_at: l.updated_at,
    })
  }
  for (const r of recipesRes.data ?? []) {
    const isNew = Math.abs(new Date(r.updated_at).getTime() - new Date(r.created_at).getTime()) < 60_000
    items.push({
      id: 'recipe_' + r.id, type: 'event', category: 'recipe', editable: false,
      title: `${isNew ? '新增配方' : '修改配方'}：${r.name}`,
      summary: [r.category && `分類：${r.category}`, r.cup_size && `杯型：${r.cup_size}`, r.source && `來源：${r.source}`].filter(Boolean).join(' / '),
      staff: '配方管理', created_at: r.updated_at,
    })
  }
  for (const e of expRes.data ?? []) {
    items.push({
      id: 'exp_' + e.id, type: 'event', category: 'experiment', editable: false,
      title: `研發實驗：${[e.code, e.product_name].filter(Boolean).join(' ') || '未命名'}`,
      summary: [e.objective && `目的：${e.objective}`, e.conclusion && `結論：${e.conclusion}`, e.rating != null && `評分：${e.rating}`, e.status && `狀態：${e.status}`].filter(Boolean).join('\n'),
      staff: '研發實驗室', created_at: e.updated_at,
    })
  }
  for (const v of sensRes.data ?? []) {
    items.push({
      id: 'sens_' + v.id, type: 'event', category: 'sensory', editable: false,
      title: `感官評測：${v.sample_name || '樣品'}`,
      summary: [v.overall != null && `整體評分：${v.overall}`, v.comments].filter(Boolean).join('\n'),
      staff: v.tester_name || '評測員', created_at: v.created_at,
    })
  }
  for (const k of knowRes.data ?? []) {
    items.push({
      id: 'know_' + k.id, type: 'event', category: 'knowledge', editable: false,
      title: `研發知識庫：${k.title || '新增資料'}`, summary: k.kind ? `類型：${k.kind}` : '',
      staff: '研發知識庫', created_at: k.created_at,
    })
  }

  items.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
  await attachStaffEmail(db, items)
  await signAttachments(db, items.map(i => i.attachments ?? []))

  const byStaff: Record<string, number> = {}
  for (const it of items) byStaff[it.staff] = (byStaff[it.staff] ?? 0) + 1

  return NextResponse.json({
    items, days, total: items.length,
    manualCount: items.filter(i => i.type === 'manual').length,
    chatCount: items.filter(i => i.type === 'chat').length,
    eventCount: items.filter(i => i.type === 'event').length,
    byStaff: Object.entries(byStaff).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
  })
}

// POST { action: 'create', title, summary, attachments } → 新增手動日誌
// POST { chat_id } 或 {} → 立即生成／更新 AI 討論摘要
export async function POST(req: NextRequest) {
  const ctx = await getUnitContext('rd')
  if (!ctx.ok) return NextResponse.json({ error: ctx.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: ctx.status })
  const b = await req.json().catch(() => ({}))

  if (b.action === 'create') {
    const title = s(b.title), summary = s(b.summary)
    if (!title && !summary) return NextResponse.json({ error: '標題或內容必填' }, { status: 400 })
    const now = new Date().toISOString()
    const me = await nameOf(ctx, ctx.userId)
    const { data, error } = await ctx.admin.from('rd_logs').insert({
      owner_id: ctx.ownerId, chat_id: null, user_id: ctx.userId, user_name: me,
      title: title || '研發日誌', summary: summary || title,
      attachments: stampAttachments(cleanAttachments(b.attachments, `rd/${ctx.ownerId}/`), [], { id: ctx.userId, name: me }),
      created_at: now, updated_at: now,
    }).select('id').single()
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true, id: data.id })
  }

  const chatId = s(b.chat_id)
  if (chatId) {
    const ok = await summarizeChat(ctx.admin, ctx.ownerId, chatId, true)
    return NextResponse.json({ ok, updated: ok ? 1 : 0 })
  }
  const { data: chats } = await ctx.admin.from('rd_chats').select('id').eq('owner_id', ctx.ownerId).order('updated_at', { ascending: false }).limit(30)
  let updated = 0
  for (const c of chats ?? []) if (await summarizeChat(ctx.admin, ctx.ownerId, c.id)) updated++
  return NextResponse.json({ ok: true, updated })
}

// 只能改／刪手動日誌；管理者可改全部，一般同仁只能改自己的
async function editableLog(ctx: Awaited<ReturnType<typeof getUnitContext>>, id: string) {
  const { data } = await ctx.admin.from('rd_logs').select('id, chat_id, user_id, attachments').eq('id', id).eq('owner_id', ctx.ownerId).maybeSingle()
  if (!data || data.chat_id) return null
  if (!ctx.isAdmin && data.user_id && data.user_id !== ctx.userId) return null
  return data
}

// PATCH { id, title, summary, attachments }
export async function PATCH(req: NextRequest) {
  const ctx = await getUnitContext('rd')
  if (!ctx.ok) return NextResponse.json({ error: ctx.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: ctx.status })
  const b = await req.json().catch(() => ({}))
  const log = await editableLog(ctx, s(b.id))
  if (!log) return NextResponse.json({ error: '無法修改此日誌' }, { status: 403 })
  const title = s(b.title), summary = s(b.summary)
  if (!title && !summary) return NextResponse.json({ error: '標題或內容必填' }, { status: 400 })
  const prev = cleanAttachments(log.attachments, '')
  const next = stampAttachments(cleanAttachments(b.attachments, `rd/${ctx.ownerId}/`), prev, { id: ctx.userId, name: await nameOf(ctx, ctx.userId) })
  const { error } = await ctx.admin.from('rd_logs').update({
    title: title || '研發日誌', summary: summary || title, attachments: next, translations: {}, updated_at: new Date().toISOString(),
  }).eq('id', log.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  await removeAttachments(ctx.admin, prev.map(a => a.path).filter(p => !next.some(n => n.path === p)))
  return NextResponse.json({ ok: true })
}

// DELETE { id }
export async function DELETE(req: NextRequest) {
  const ctx = await getUnitContext('rd')
  if (!ctx.ok) return NextResponse.json({ error: ctx.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: ctx.status })
  const b = await req.json().catch(() => ({}))
  const log = await editableLog(ctx, s(b.id))
  if (!log) return NextResponse.json({ error: '無法刪除此日誌' }, { status: 403 })
  const { error } = await ctx.admin.from('rd_logs').delete().eq('id', log.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  await removeAttachments(ctx.admin, cleanAttachments(log.attachments, '').map(a => a.path))
  return NextResponse.json({ ok: true })
}
