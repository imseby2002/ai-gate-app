import type { SupabaseClient } from '@supabase/supabase-js'
import { MAX_DEVICES_PER_ACCOUNT } from './constants'
import type { UserDevice } from './types'

type RegisterResult =
  | { ok: true }
  | { ok: false; max: number; devices: UserDevice[] }

// 登入後呼叫：已登記過的裝置更新 last_seen；新裝置若超過上限則拒絕並附上目前裝置清單
export async function registerDevice(
  supabase: SupabaseClient,
  userId: string,
  deviceId: string,
  label: string | null
): Promise<RegisterResult> {
  const { data: existing } = await supabase
    .from('user_devices')
    .select('id')
    .eq('user_id', userId)
    .eq('device_id', deviceId)
    .maybeSingle()

  if (existing) {
    await supabase
      .from('user_devices')
      .update({ last_seen_at: new Date().toISOString(), label })
      .eq('id', existing.id)
    return { ok: true }
  }

  const { count } = await supabase
    .from('user_devices')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)

  if ((count ?? 0) >= MAX_DEVICES_PER_ACCOUNT) {
    const { data: devices } = await supabase
      .from('user_devices')
      .select('id, device_id, label, last_seen_at, created_at')
      .eq('user_id', userId)
      .order('last_seen_at', { ascending: true })
    return { ok: false, max: MAX_DEVICES_PER_ACCOUNT, devices: devices ?? [] }
  }

  await supabase.from('user_devices').insert({ user_id: userId, device_id: deviceId, label })
  return { ok: true }
}
