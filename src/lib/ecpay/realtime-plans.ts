// 即時同步（Channex 等第三方）add-on — 美金計價；結帳當下用 lib/fx.ts 即時匯率換算成整數台幣。
// 全檔通用、與方案脫鉤：任何訂房層級都可另購，開通後 booking_subscriptions.realtime_sync_active=true
// 並記到期日。v1 為一次性付款（到期前需自行再次購買延續）。
//   月繳 $15、年繳 $150（約省 2 個月）。
//   一次性啟用費 $25：付費版（有效的客服或訂房付費訂閱）免收，免費版首購收。
//   免費版加購限年繳（攤平第三方平台費，避免月繳短期進出）。
export const REALTIME_ADDON_PACKAGES = [
  { id: 'realtime_monthly', cycle: 'monthly', usdPrice: 15,  label: '即時同步 Add-on（月繳）' },
  { id: 'realtime_yearly',  cycle: 'yearly',  usdPrice: 150, label: '即時同步 Add-on（年繳）' },
] as const satisfies ReadonlyArray<{
  id: string
  cycle: 'monthly' | 'yearly'
  usdPrice: number
  label: string
}>

export type RealtimeAddonPackageId = typeof REALTIME_ADDON_PACKAGES[number]['id']

// 免費版首次啟用即時同步的一次性啟用費（美金）
export const REALTIME_ACTIVATION_FEE_USD = 25
