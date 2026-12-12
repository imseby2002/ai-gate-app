'use client'

import { useState } from 'react'
import { Check, Sparkles, Loader2, Lock, RefreshCw } from 'lucide-react'
import { BUNDLE_PLAN_PACKAGES, type BundlePlanPackageId } from '@/lib/ecpay/bundle-plans'
import {
  REALTIME_ADDON_PACKAGES,
  REALTIME_ACTIVATION_FEE_USD,
  type RealtimeAddonPackageId,
} from '@/lib/ecpay/realtime-plans'

type Cycle = 'monthly' | 'yearly'

const priceOf = (id: BundlePlanPackageId): number =>
  BUNDLE_PLAN_PACKAGES.find(p => p.id === id)?.usdPrice ?? 0

const rtPriceOf = (id: RealtimeAddonPackageId): number =>
  REALTIME_ADDON_PACKAGES.find(p => p.id === id)?.usdPrice ?? 0

const TIERS = [
  {
    bundle: 'standard' as const,
    name: '民宿標準',
    highlight: true,
    monthlyId: 'standard_monthly' as BundlePlanPackageId,
    yearlyId: 'standard_yearly' as BundlePlanPackageId,
    features: [
      '客服 CORE：報價計算機、工單、收件匣、自動學習',
      '5 個平台接入（LINE／IG／FB）',
      '訂房全功能＋讀後台連接器＋Email 轉單',
      '8 間房源（超出 $4／間）',
      '1 位客服協作者',
    ],
  },
  {
    bundle: 'flagship' as const,
    name: '民宿旗艦',
    highlight: false,
    monthlyId: 'flagship_monthly' as BundlePlanPackageId,
    yearlyId: 'flagship_yearly' as BundlePlanPackageId,
    features: [
      '包含標準全部功能',
      '客服升級 PRO：WhatsApp 個人版、即時網路搜尋',
      '10 個平台接入',
      '5 位客服協作者',
      '每月 1 次免費協助設定',
    ],
  },
]

export function BundlePlanPage({ canSettings }: { canSettings: boolean }) {
  const [cycle, setCycle] = useState<Cycle>('yearly')
  const [checkingOut, setCheckingOut] = useState<string | null>(null)

  const checkout = async (packageId: string, endpoint = '/api/billing/create-bundle-plan-checkout') => {
    setCheckingOut(packageId)
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packageId, returnUrl: window.location.href }),
      })
      const data = await res.json()
      if (!res.ok) { alert(data.error ?? '建立訂單失敗'); return }

      const form = document.createElement('form')
      form.method = 'POST'
      form.action = data.paymentUrl
      form.target = '_blank'
      for (const [key, value] of Object.entries(data.params as Record<string, string>)) {
        const input = document.createElement('input')
        input.type = 'hidden'
        input.name = key
        input.value = String(value)
        form.appendChild(input)
      }
      document.body.appendChild(form)
      form.submit()
      document.body.removeChild(form)
    } catch {
      alert('網路錯誤，請稍後再試')
    } finally {
      setCheckingOut(null)
    }
  }

  return (
    <div className="min-h-[100dvh] bg-gradient-to-b from-slate-50 to-white dark:from-background dark:to-background">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-10 pb-16 space-y-6">
        <div className="rounded-2xl bg-gradient-to-r from-primary to-violet-600 px-5 py-4 text-white">
          <div className="flex items-center gap-2 text-lg sm:text-xl font-extrabold">
            <Sparkles className="h-5 w-5 shrink-0" />
            民宿組合方案
          </div>
          <p className="text-white/85 text-xs sm:text-sm mt-1">
            客服＋訂房一次購買、同時開通，比分開買更省。
          </p>
        </div>

        <div className="flex items-center justify-between flex-wrap gap-2">
          <div>
            <h1 className="text-xl font-bold text-foreground">選擇組合方案</h1>
            <p className="text-sm text-muted-foreground mt-0.5">一次付款同時升級客服與訂房，兩邊同到期日。</p>
          </div>
          <div className="flex gap-1 text-xs">
            <button onClick={() => setCycle('yearly')}
              className={`px-2.5 py-1 rounded-lg ${cycle === 'yearly' ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground'}`}>
              年繳
            </button>
            <button onClick={() => setCycle('monthly')}
              className={`px-2.5 py-1 rounded-lg ${cycle === 'monthly' ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground'}`}>
              月繳
            </button>
          </div>
        </div>

        {!canSettings && (
          <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">
            <Lock className="h-4 w-4 mt-0.5 shrink-0" />
            <span>只有民宿負責人或管理員可以購買方案。</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {TIERS.map(tier => {
            const packageId = cycle === 'monthly' ? tier.monthlyId : tier.yearlyId
            const monthlyUsd = priceOf(tier.monthlyId)
            const yearlyUsd = priceOf(tier.yearlyId)
            const yearlyMonthlyEquiv = yearlyUsd / 12
            const savingsPct = monthlyUsd > 0 ? Math.round((1 - yearlyUsd / (monthlyUsd * 12)) * 100) : 0

            return (
              <div key={tier.bundle}
                className={`rounded-xl border bg-card p-5 space-y-3 ${tier.highlight ? 'border-primary bg-primary/5 ring-1 ring-primary' : ''}`}>
                <div className="flex items-center justify-between">
                  <span className="text-base font-bold text-foreground">{tier.name}</span>
                  {tier.highlight && (
                    <span className="flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-primary text-primary-foreground font-medium">
                      <Sparkles className="h-3 w-3" />推薦
                    </span>
                  )}
                </div>

                {cycle === 'monthly' ? (
                  <div className="text-2xl font-bold text-foreground">
                    ${monthlyUsd} <span className="text-xs font-normal text-muted-foreground">美金 / 月</span>
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    <div className="flex items-baseline gap-1.5 flex-wrap">
                      <span className="text-xs line-through text-muted-foreground">${monthlyUsd}</span>
                      <span className="text-2xl font-bold text-foreground">${yearlyMonthlyEquiv.toFixed(2)}</span>
                      <span className="text-xs font-normal text-muted-foreground">美金 / 月</span>
                      {savingsPct > 0 && <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-green-100 text-green-700 font-medium">省 {savingsPct}%</span>}
                    </div>
                    <div className="text-[10px] text-muted-foreground">年繳一次收 ${yearlyUsd} 美金</div>
                  </div>
                )}

                <ul className="text-xs text-muted-foreground space-y-1.5">
                  {tier.features.map(f => (
                    <li key={f} className="flex items-start gap-1.5">
                      <Check className="h-3.5 w-3.5 mt-0.5 text-primary shrink-0" />
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>

                <button
                  onClick={() => checkout(packageId)}
                  disabled={!canSettings || checkingOut === packageId}
                  className="w-full mt-1 py-2 rounded-lg text-xs font-semibold text-primary-foreground bg-primary hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-1.5"
                >
                  {checkingOut === packageId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  購買此組合
                </button>
              </div>
            )
          })}
        </div>

        {(() => {
          const rtId: RealtimeAddonPackageId = cycle === 'monthly' ? 'realtime_monthly' : 'realtime_yearly'
          const rtMonthly = rtPriceOf('realtime_monthly')
          const rtYearly = rtPriceOf('realtime_yearly')
          const rtUsd = cycle === 'monthly' ? rtMonthly : rtYearly
          return (
            <div className="rounded-xl border border-violet-200 dark:border-violet-900 bg-violet-50/60 dark:bg-violet-950/30 p-5 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="flex items-center gap-1.5 text-base font-bold text-foreground">
                  <RefreshCw className="h-4 w-4 text-violet-600" />
                  即時同步加購
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-violet-600 text-white font-medium">Add-on</span>
              </div>
              <p className="text-xs text-muted-foreground">
                接通 Channex 等第三方通路管理，OTA 兩向即時同步、秒級防超賣。開通後自動停用 iCal／Email 擷取，避免多來源打架。
              </p>
              {cycle === 'monthly' ? (
                <div className="text-2xl font-bold text-foreground">
                  ${rtUsd} <span className="text-xs font-normal text-muted-foreground">美金 / 月</span>
                </div>
              ) : (
                <div className="space-y-0.5">
                  <div className="flex items-baseline gap-1.5 flex-wrap">
                    <span className="text-xs line-through text-muted-foreground">${rtMonthly}</span>
                    <span className="text-2xl font-bold text-foreground">${(rtYearly / 12).toFixed(2)}</span>
                    <span className="text-xs font-normal text-muted-foreground">美金 / 月</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-green-100 text-green-700 font-medium">省 {Math.round((1 - rtYearly / (rtMonthly * 12)) * 100)}%</span>
                  </div>
                  <div className="text-[10px] text-muted-foreground">年繳一次收 ${rtYearly} 美金</div>
                </div>
              )}
              <ul className="text-xs text-muted-foreground space-y-1.5">
                <li className="flex items-start gap-1.5"><Check className="h-3.5 w-3.5 mt-0.5 text-violet-600 shrink-0" /><span>涵蓋 8 間房源，超出每間另計</span></li>
                <li className="flex items-start gap-1.5"><Check className="h-3.5 w-3.5 mt-0.5 text-violet-600 shrink-0" /><span>付費方案免一次性啟用費；免費版首購加收 ${REALTIME_ACTIVATION_FEE_USD} 美金，且限年繳</span></li>
              </ul>
              <button
                onClick={() => checkout(rtId, '/api/billing/create-realtime-addon-checkout')}
                disabled={!canSettings || checkingOut === rtId}
                className="w-full mt-1 py-2 rounded-lg text-xs font-semibold text-white bg-violet-600 hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-1.5"
              >
                {checkingOut === rtId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                加購即時同步
              </button>
            </div>
          )
        })()}

        <div className="text-[11px] text-muted-foreground space-y-1">
          <p>付款完成後立即開通，客服與訂房兩邊同一到期日；目前為一次性付款，到期前請再次購買以延續。</p>
          <p>即時同步（OTA 兩向）為另購 add-on，不含在組合月費內；加購同為一次性付款，到期後自動恢復 iCal／Email 擷取。</p>
        </div>
      </div>
    </div>
  )
}
