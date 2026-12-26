// GET  /api/auth/devices — 列出目前帳號已登入過的裝置
// POST /api/auth/devices — 登入後註冊/更新本裝置；超過上限回傳 403 + 既有裝置清單
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { MAX_DEVICES_PER_ACCOUNT } from '@/lib/accountDevices/constants'
import { registerDevice } from '@/lib/accountDevices/server'

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { data, error } = await supabase
    .from('user_devices')
    .select('id, device_id, label, last_seen_at, created_at')
    .eq('user_id', user.id)
    .order('last_seen_at', { ascending: false })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({ devices: data ?? [], max: MAX_DEVICES_PER_ACCOUNT })
}

export async function POST(request: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const body = await request.json().catch(() => null) as { deviceId?: string; label?: string } | null
  const deviceId = body?.deviceId?.trim()
  if (!deviceId) return NextResponse.json({ error: 'device_id required' }, { status: 400 })
  const label = (body?.label || '').slice(0, 100) || null

  const result = await registerDevice(supabase, user.id, deviceId, label)
  if (!result.ok) {
    return NextResponse.json({ error: 'device_limit', max: result.max, devices: result.devices }, { status: 403 })
  }
  return NextResponse.json({ ok: true })
}
