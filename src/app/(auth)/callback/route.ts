import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { SYSTEMS, isSystemKey, systemForHost, SYSTEM_SUBDOMAIN } from '@/lib/systems'
import { registerDevice } from '@/lib/accountDevices/server'
import { deviceLabelFromUA } from '@/lib/accountDevices/label'

export async function GET(request: NextRequest) {
  const url = new URL(request.url)
  const { searchParams, origin } = url
  const code = searchParams.get('code')
  // 系統判定優先序：跨子域 cookie(oauth_sys) > ?system > 子域名推斷。
  // cookie 不受 OAuth redirect 丟 query / fallback 到 Site URL 影響，最可靠。
  const cookieSys = request.cookies.get('oauth_sys')?.value
  const system = searchParams.get('system')
  const sysKey = isSystemKey(cookieSys) ? cookieSys
    : isSystemKey(system) ? system
    : systemForHost(url.host.split(':')[0])
  const next = searchParams.get('next') ?? (sysKey ? SYSTEMS[sysKey].home : '/apps')
  const oauthDeviceId = request.cookies.get('oauth_device_id')?.value

  if (code) {
    const supabase = await createClient()
    const { data, error } = await supabase.auth.exchangeCodeForSession(code)
    if (error) {
      console.error('[callback] exchangeCodeForSession 失敗:', error.message, { code: error.code, status: error.status })
    }
    if (!error) {
      // Google 登入繞過 SystemAuth 表單的裝置檢查，這裡用 oauth_device_id cookie
      // 帶來的裝置 id 補做同一套裝置數量限制；超過上限則導回登入頁讓使用者移除舊裝置。
      let deviceBlocked = false
      const authedUser = data.session?.user
      if (authedUser && oauthDeviceId) {
        const label = deviceLabelFromUA(request.headers.get('user-agent') || '')
        const result = await registerDevice(supabase, authedUser.id, oauthDeviceId, label)
        deviceBlocked = !result.ok
      }

      // 功能頁落回對應子域：callback 可能落在 www，依系統重建子域 host。
      // session cookie 已設 domain=.im-tourist.com 跨子域共享，跳轉後仍保持登入。
      let base = origin
      if (sysKey && url.hostname.endsWith('im-tourist.com')) {
        const targetSub = SYSTEM_SUBDOMAIN[sysKey]
        if (targetSub) base = `https://${targetSub}.im-tourist.com`
      }
      // 用 ?_si= 把 system 傳給 client，由 ScopeManager 寫入 sessionStorage（per-tab）
      const redirectUrl = new URL(deviceBlocked ? `${base}${sysKey ? `/login/${sysKey}` : '/login'}` : `${base}${next}`)
      if (sysKey) {
        redirectUrl.searchParams.set('_si', sysKey)
      }
      if (deviceBlocked) {
        redirectUrl.searchParams.set('deviceLimit', '1')
      }
      const res = NextResponse.redirect(redirectUrl.toString())
      // 用完即清除一次性 cookie（兩種 domain 都清，確保子域/主域都失效）
      res.cookies.set('oauth_sys', '', { path: '/', maxAge: 0 })
      res.cookies.set('oauth_sys', '', { path: '/', maxAge: 0, domain: '.im-tourist.com' })
      res.cookies.set('oauth_device_id', '', { path: '/', maxAge: 0 })
      res.cookies.set('oauth_device_id', '', { path: '/', maxAge: 0, domain: '.im-tourist.com' })
      return res
    }
  }

  if (!code) {
    console.error('[callback] 缺少 code 參數', { url: request.url })
  }
  return NextResponse.redirect(`${origin}/login?error=auth_callback_error`)
}
