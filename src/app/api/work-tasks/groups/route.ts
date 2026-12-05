import { NextRequest, NextResponse } from 'next/server'
import { CHANNEL_LABEL, availableChannels, createGroupBindCode, type Channel } from '@/lib/hr/channel-bind'
import { getWorkTaskContext } from '../_ctx'

const deny = (s: number) => NextResponse.json({ error: s === 401 ? 'Unauthorized' : 'Forbidden' }, { status: s })

// 主管通知群組（選用）：已綁定群組、可選門市、公司官方帳號
export async function GET() {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  const [{ data: groups }, { data: emps }, channels] = await Promise.all([
    ctx.admin.from('hr_notify_groups').select('id, store, channel, display_name, created_at').eq('owner_id', ctx.ownerId).order('created_at'),
    ctx.admin.from('hr_employees').select('store, managed_stores').eq('owner_id', ctx.ownerId).eq('status', 'active'),
    availableChannels(ctx.ownerId),
  ])
  const stores = new Set<string>()
  for (const e of emps ?? []) {
    if (e.store) stores.add(String(e.store))
    for (const s of Array.isArray(e.managed_stores) ? e.managed_stores : []) if (s) stores.add(String(s))
  }
  return NextResponse.json({
    groups: groups ?? [],
    stores: [...stores].sort(),
    accounts: channels.filter(c => c.channel === 'line' || c.channel === 'telegram').map(c => ({ channel: c.channel, label: CHANNEL_LABEL[c.channel as Channel], name: c.name ?? '' })),
    can_edit: ctx.full,
  })
}

// 產生群組綁定碼。body: { store?: string }（空＝全部門市）
export async function POST(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  if (!ctx.full) return deny(403)
  const b = await req.json().catch(() => ({}))
  const store = typeof b.store === 'string' && b.store.trim() ? b.store.trim().slice(0, 100) : null
  const r = await createGroupBindCode(ctx.admin, ctx.ownerId, store)
  return NextResponse.json({ code: `GR${r.code}`, expires_at: r.expires_at })
}

// 解除群組。body: { id }
export async function DELETE(req: NextRequest) {
  const ctx = await getWorkTaskContext()
  if (!ctx.ok) return deny(ctx.status)
  if (!ctx.full) return deny(403)
  const { id } = await req.json().catch(() => ({}))
  if (typeof id !== 'string') return NextResponse.json({ error: 'bad id' }, { status: 400 })
  await ctx.admin.from('hr_notify_groups').delete().eq('owner_id', ctx.ownerId).eq('id', id)
  return NextResponse.json({ ok: true })
}
