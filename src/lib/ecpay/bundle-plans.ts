// 民宿組合方案儲值方案 — 美金計價；結帳當下用 lib/fx.ts 即時匯率換算成整數台幣。
// 一次購買同時開通「客服（cs）」與「訂房（booking）」兩邊權限：
//   標準 = 客服 CORE ＋ 訂房 CORE；旗艦 = 客服 PRO ＋ 訂房 CORE。
// 旗艦與標準的差異在客服端（CORE→PRO）；訂房兩檔都是 CORE，多出的房間走加房費、
// 即時同步一律另購 add-on（不隨旗艦內含），故 bookingPlan 兩檔皆為 core。
// 年繳為月繳×12 打 8 折（省約 2 個月）。改價只要改這裡，不動結帳流程。
import type { CsPlan } from '@/lib/cs/entitlements'
import type { BookingPlan } from '@/lib/booking/entitlements'

export const BUNDLE_PLAN_PACKAGES = [
  { id: 'standard_monthly', bundle: 'standard', csPlan: 'core', bookingPlan: 'core', cycle: 'monthly', usdPrice: 19,  label: '民宿組合 標準方案（月繳）' },
  { id: 'standard_yearly',  bundle: 'standard', csPlan: 'core', bookingPlan: 'core', cycle: 'yearly',  usdPrice: 182, label: '民宿組合 標準方案（年繳）' },
  { id: 'flagship_monthly', bundle: 'flagship', csPlan: 'pro',  bookingPlan: 'core', cycle: 'monthly', usdPrice: 35,  label: '民宿組合 旗艦方案（月繳）' },
  { id: 'flagship_yearly',  bundle: 'flagship', csPlan: 'pro',  bookingPlan: 'core', cycle: 'yearly',  usdPrice: 336, label: '民宿組合 旗艦方案（年繳）' },
] as const satisfies ReadonlyArray<{
  id: string
  bundle: 'standard' | 'flagship'
  csPlan: CsPlan
  bookingPlan: BookingPlan
  cycle: 'monthly' | 'yearly'
  usdPrice: number
  label: string
}>

export type BundlePlanPackageId = typeof BUNDLE_PLAN_PACKAGES[number]['id']
