import { NextRequest, NextResponse } from 'next/server'
import { portalEmployee } from '../_auth'
import { availableChannels, CHANNELS, createBindCode, type Channel } from '@/lib/hr/channel-bind'

type Ctx = { params: Promise<{ no: string }> }

// 我的通訊綁定：已綁定的通道與公司可綁定的通道。?code=1 同時產生新綁定碼（附帶開啟對話連結）
export async function GET(req: NextRequest, { params }: Ctx) {
  const { no } = await params
  const ctx = await portalEmployee(req, decodeURIComponent(no))
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { admin, company, emp } = ctx
  const bind = req.nextUrl.searchParams.get('code') === '1' ? await createBindCode(admin, company.ownerId, emp.id) : null
  const [{ data: bound }, available] = await Promise.all([
    admin.from('hr_employee_channels').select('channel, display_name, created_at').eq('owner_id', company.ownerId).eq('employee_id', emp.id),
    availableChannels(company.ownerId, bind?.code),
  ])
  return NextResponse.json({ bound: bound ?? [], available, code: bind?.code ?? null, expires_at: bind?.expires_at ?? null })
}

// 解除綁定。body: { channel }
export async function DELETE(req: NextRequest, { params }: Ctx) {
  const { no } = await params
  const ctx = await portalEmployee(req, decodeURIComponent(no))
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { channel } = await req.json().catch(() => ({}))
  if (!CHANNELS.includes(channel as Channel)) return NextResponse.json({ error: 'bad channel' }, { status: 400 })
  await ctx.admin.from('hr_employee_channels').delete().eq('owner_id', ctx.company.ownerId).eq('employee_id', ctx.emp.id).eq('channel', channel)
  return NextResponse.json({ ok: true })
}
