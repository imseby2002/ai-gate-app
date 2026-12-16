import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { GUEST_HEADER, verifyGuestToken } from '@/lib/meeting/access'

// 登入成員，或持有效訪客 token（會議進行中且允許訪客）的人可取得語音辨識臨時金鑰
async function allowed(req: NextRequest): Promise<boolean> {
  const guest = verifyGuestToken(req.headers.get(GUEST_HEADER))
  if (guest) {
    const { data: m } = await createAdminClient().from('meetings').select('is_active, allow_guests').eq('id', guest.m).maybeSingle()
    return !!(m?.is_active && m?.allow_guests)
  }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return !!user
}

// Soniox 臨時金鑰：https://docs.soniox.com/api-reference/auth/create_temporary_api_key
export async function GET(req: NextRequest) {
  if (!(await allowed(req))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const key = process.env.SONIOX_API_KEY
  if (!key) return NextResponse.json({ configured: false, message: 'SONIOX_API_KEY not set' })

  try {
    const res = await fetch('https://api.soniox.com/v1/auth/temporary-api-key', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ usage_type: 'transcribe_websocket', expires_in_seconds: 600 }),
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.error('[speech-token] Soniox temporary key failed:', res.status, errText)
      return NextResponse.json({ configured: false, error: `Soniox ${res.status}` }, { status: 502 })
    }
    const data = await res.json()
    return NextResponse.json({ configured: true, token: data.api_key, expiresAt: data.expires_at })
  } catch (err: unknown) {
    console.error('[speech-token] network exception:', err)
    return NextResponse.json({ configured: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 })
  }
}
