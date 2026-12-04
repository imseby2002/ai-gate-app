// POST /api/phone-relay/pair  body: { code, device_name? } — 手機用網頁產生的配對碼換取裝置 token（只回傳這一次）
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { generateDeviceToken, normalizePairCode, sha256 } from '@/lib/connector/auth'

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const code = normalizePairCode(String(body.code ?? ''))
  if (code.length !== 9) return NextResponse.json({ error: '配對碼格式錯誤' }, { status: 400 })
  const deviceName = String(body.device_name ?? '').trim().slice(0, 80)
  const token = generateDeviceToken()
  const now = new Date().toISOString()
  const admin = createAdminClient()
  // 原子消耗配對碼：未過期、尚未配對才會更新到
  const { data: device } = await admin.from('phone_relay_devices')
    .update({ token_hash: sha256(token), pair_code_hash: null, pair_expires_at: null, paired_at: now, last_seen_at: now, ...(deviceName ? { name: deviceName } : {}) })
    .eq('pair_code_hash', sha256(code)).is('paired_at', null).is('revoked_at', null).gt('pair_expires_at', now)
    .select('id, name').maybeSingle()
  if (!device) return NextResponse.json({ error: '配對碼無效或已過期，請在網頁重新產生' }, { status: 400 })
  return NextResponse.json({ ok: true, token, device })
}
