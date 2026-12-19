import { Fragment } from 'react'
import Link from 'next/link'
import type { Metadata } from 'next'
import { Check, Sparkles, RefreshCw } from 'lucide-react'
import { CsDarkHeader, CsFinalCta, CsFooter, CsGradText, CS_GRAD } from '../_cs/ui'
import { introTr } from '@/lib/i18n-data/server'
import { BUNDLE_PLAN_PACKAGES, type BundlePlanPackageId } from '@/lib/ecpay/bundle-plans'
import { REALTIME_ADDON_PACKAGES, REALTIME_ACTIVATION_FEE_USD } from '@/lib/ecpay/realtime-plans'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '民宿組合方案｜IM-TOURIST',
  description: '客服＋訂房一次購買、同時開通，比分開買更省。體驗 $0／標準 $19／旗艦 $35，即時同步可另購 add-on。',
}

const priceOf = (id: BundlePlanPackageId): number =>
  BUNDLE_PLAN_PACKAGES.find(p => p.id === id)?.usdPrice ?? 0
const rtPrice = (cycle: 'monthly' | 'yearly'): number =>
  REALTIME_ADDON_PACKAGES.find(p => p.cycle === cycle)?.usdPrice ?? 0

type Tier = {
  key: string
  name: string
  fit: string
  highlight: boolean
  monthly: number
  yearly: number
  features: string[]
}

const TIERS: Tier[] = [
  {
    key: 'free',
    name: '民宿體驗',
    fit: '先免費上線，試用客服與訂房',
    highlight: false,
    monthly: 0,
    yearly: 0,
    features: [
      '客服：基礎資料、L2 回覆、3 平台接入',
      '訂房：官網固定模板、iCal 同步、動態定價、優惠碼',
      '讀後台連接器（限 2 平台）',
      '房源基數 5 間（超出 $3/間）',
    ],
  },
  {
    key: 'standard',
    name: '民宿標準',
    fit: '自己經營幾間房，要完整客服與訂房',
    highlight: true,
    monthly: priceOf('standard_monthly'),
    yearly: priceOf('standard_yearly'),
    features: [
      '客服 CORE：報價計算機、工單、收件匣、自動學習',
      '5 個平台接入（LINE／IG／FB）',
      '訂房全功能＋讀後台連接器＋Email 轉單＋官網 AI 設計',
      '房源基數 8 間（超出 $4/間）',
      '1 位客服協作者',
    ],
  },
  {
    key: 'flagship',
    name: '民宿旗艦',
    fit: '上架多平台、團隊協作',
    highlight: false,
    monthly: priceOf('flagship_monthly'),
    yearly: priceOf('flagship_yearly'),
    features: [
      '包含標準全部功能',
      '客服升級 PRO：WhatsApp 個人版、即時網路搜尋',
      '10 個平台接入',
      '5 位客服協作者',
      '每月 1 次免費協助設定',
    ],
  },
]

const COMPARE: Array<{ label: string; values: [string, string, string] }> = [
  { label: '客服平台接入數', values: ['3', '5', '10'] },
  { label: '自動報價計算機', values: ['—', '✓', '✓'] },
  { label: '收件匣＋工單', values: ['—', '✓', '✓'] },
  { label: 'WhatsApp 個人版', values: ['—', '—', '✓'] },
  { label: '客服協作者', values: ['0', '1', '5'] },
  { label: '官網 AI 設計', values: ['固定模板', '✓', '✓'] },
  { label: '讀後台連接器', values: ['限 2 平台', '全部平台', '全部平台'] },
  { label: 'Email 轉單（AI 解析）', values: ['—', '✓', '✓'] },
  { label: '房源基數', values: ['5', '8', '10'] },
  { label: '超出加房', values: ['$3/間', '第 9 間 $4/間', '第 11 間 $3/間'] },
  { label: '即時同步 60+ 平台', values: ['另購', '另購', '另購'] },
]

function cell(v: string) {
  if (v === '✓') return <Check className="h-4 w-4 mx-auto text-[#0f9d6e]" />
  if (v === '—') return <span className="text-[#b9c6ce]">—</span>
  return <span>{v}</span>
}

export default async function IntroBundlePage() {
  const tr = await introTr()
  const rtM = rtPrice('monthly')
  const rtY = rtPrice('yearly')
  return (
    <div className="min-h-screen bg-[#f3f6f8] text-[#0f1720]">
      <CsDarkHeader
        eyebrow={tr('民宿組合方案')}
        title={<>{tr('客服＋訂房，')}<CsGradText>{tr('一次開通更省')}</CsGradText></>}
        sub={tr('民宿專屬打包：智能客服與訂房系統一次購買、同時開通，兩邊同一到期日，比分開買更划算。')}
      />

      {/* PLAN CARDS */}
      <section className="max-w-5xl mx-auto px-6 -mt-2 pt-10 pb-6">
        <div className="grid gap-3.5 sm:grid-cols-3">
          {TIERS.map(tier => {
            const hi = tier.highlight
            const savePct = tier.monthly > 0 ? Math.round((1 - tier.yearly / (tier.monthly * 12)) * 100) : 0
            return (
              <div key={tier.key} className={`relative flex flex-col rounded-2xl bg-white p-5 border ${hi ? 'border-[#2563eb] shadow-[0_16px_40px_rgba(37,99,235,0.16)]' : 'border-[#dde5ea]'}`}>
                {hi && <span className="absolute -top-2.5 left-5 text-[11px] font-bold text-white rounded-full px-2.5 py-0.5" style={{ background: CS_GRAD }}>{tr('最多人選')}</span>}
                <div className="font-extrabold tracking-wide text-[15px]">{tr(tier.name)}</div>
                <div className="text-[12.5px] text-[#56646d] mt-1 min-h-[36px]">{tr(tier.fit)}</div>
                <div className="mt-3">
                  <span className="text-[36px] font-black leading-none">${tier.monthly}</span>
                  <span className="text-[13px] text-[#56646d]">{' '}{tr('美元／月')}</span>
                </div>
                <div className="text-[12px] text-[#56646d] mt-1 min-h-[18px]">
                  {tier.yearly > 0
                    ? <>{tr('年繳 $')}{tier.yearly}{tr('（約 $')}{(tier.yearly / 12).toFixed(1)}{tr('／月，省')}{' '}{savePct}%）</>
                    : tr('永久免費')}
                </div>
                <ul className="mt-4 space-y-1.5 text-[13.5px] flex-1">
                  {tier.features.map(f => (
                    <li key={f} className="flex gap-2"><Check className="h-4 w-4 mt-0.5 shrink-0 text-[#0d8f8e]" />{tr(f)}</li>
                  ))}
                </ul>
                <Link href="/register"
                  className={`mt-5 text-center font-bold text-[14px] rounded-xl py-2.5 ${hi ? 'text-white' : 'border border-[#cfd9df] text-[#0f1720] hover:border-[#0d8f8e]'}`}
                  style={hi ? { background: CS_GRAD } : undefined}>
                  {tier.monthly === 0 ? tr('免費開始') : tr('註冊後選購')}
                </Link>
              </div>
            )
          })}
        </div>
        <p className="mt-3 text-[12px] text-[#7b8a94]">{tr('組合價一律 ≥ 單買客服、< 各自單買相加；付款完成後立即開通，客服與訂房兩邊同一到期日。目前為一次性付款，到期前請再次購買以延續。')}</p>
      </section>

      {/* REALTIME ADD-ON */}
      <section className="max-w-5xl mx-auto px-6 pb-6">
        <div className="rounded-2xl border border-[#c9b8f0] bg-white p-5 flex flex-col sm:flex-row sm:items-center gap-4">
          <div className="flex-1">
            <div className="flex items-center gap-2 font-extrabold text-[15px]">
              <RefreshCw className="h-4 w-4 text-[#7c3aed]" />{tr('即時同步 Add-on')}
            </div>
            <p className="text-[13px] text-[#56646d] mt-1">
              {tr('接通 Channex 等第三方通路管理，OTA 兩向即時同步、秒級防超賣。全檔皆可另購；涵蓋 8 間房源，付費方案免啟用費，免費版首購加收 $')}{REALTIME_ACTIVATION_FEE_USD}{tr(' 且限年繳。')}
            </p>
          </div>
          <div className="text-right shrink-0">
            <div className="text-[24px] font-black leading-none">${rtM}<span className="text-[12px] font-normal text-[#56646d]">{tr('／月')}</span></div>
            <div className="text-[12px] text-[#56646d] mt-1">{tr('或年繳 $')}{rtY}</div>
          </div>
        </div>
      </section>

      {/* COMPARISON */}
      <section className="max-w-5xl mx-auto px-6 py-8">
        <h2 className="text-[clamp(22px,3.6vw,30px)] font-black tracking-tight mb-4">{tr('三檔功能比較')}</h2>
        <div className="overflow-x-auto rounded-2xl border border-[#dde5ea] bg-white">
          <table className="w-full min-w-[560px] text-[13.5px]">
            <thead>
              <tr className="border-b border-[#dde5ea] bg-[#f7fafb]">
                <th className="text-left font-bold px-4 py-3">{tr('功能')}</th>
                {TIERS.map(t => (
                  <th key={t.key} className={`px-3 py-3 font-extrabold tracking-wide text-center ${t.highlight ? 'text-[#2563eb]' : ''}`}>{tr(t.name)}</th>
                ))}
              </tr>
              <tr className="border-b border-[#dde5ea] text-[12px] text-[#56646d]">
                <td className="px-4 py-2">{tr('月費（美元）')}</td>
                {TIERS.map(t => <td key={t.key} className="px-3 py-2 text-center font-bold text-[#0f1720]">${t.monthly}</td>)}
              </tr>
            </thead>
            <tbody>
              {COMPARE.map(r => (
                <Fragment key={r.label}>
                  <tr className="border-t border-[#eef2f4]">
                    <td className="px-4 py-2.5 font-medium">{tr(r.label)}</td>
                    {r.values.map((v, i) => (
                      <td key={i} className={`px-3 py-2.5 text-center ${i === 1 ? 'bg-[#2563eb]/[0.04]' : ''}`}>{cell(v)}</td>
                    ))}
                  </tr>
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-[12px] text-[#7b8a94]">{tr('即時同步為另購 add-on，不含在任何組合月費內。需要客服頂階（無限平台／協作者）請走單獨方案或企業客製。')}</p>
      </section>

      <CsFinalCta title={tr('先免費用，覺得好再升級')} sub={tr('體驗版即可同時試用客服與訂房，不限訊息則數。')} />
      <CsFooter />
    </div>
  )
}
