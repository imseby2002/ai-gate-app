'use client'
import { useEffect, useState } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { Zap, Check, Lock } from 'lucide-react'

type BookingPlan = 'free' | 'core' | 'pro' | 'enterprise'
type Locale = 'zh-TW' | 'en' | 'vi'

const COPY: Record<Locale, {
  title: string; subtitle: string
  lockedText: string
  buyMonthly: string
  buyYearly: string
  statusBadge: string
  eligibleNote: string
  desc: string
  channelsLabel: string
  footnote: string
  addonNote: string
  channels: string[]
}> = {
  'zh-TW': {
    title: '即時同步',
    subtitle: '秒級同步各大訂房平台的房況與訂單，避免超賣',
    lockedText: '即時同步為另購 add-on，全檔皆可加購，尚未開通。',
    buyMonthly: '月繳加購 $15',
    buyYearly: '年繳加購 $150',
    statusBadge: '已開通',
    eligibleNote: '即時同步 add-on 生效中',
    desc: '我們會協助你完成通路串接設定，開通後訂單會秒級同步進每日入住表，不用再手動比對各平台後台。',
    channelsLabel: '支援通路',
    footnote: '開通需要協助設定，請透過「協助設定」額度或聯繫客服安排，我們會主動與你聯繫完成串接。',
    addonNote: '涵蓋 8 間房源，超過每間另計；付費方案免啟用費，免費版首購加收 $25 且限年繳。',
    channels: ['Booking.com', 'Airbnb', 'Agoda', 'Expedia', 'Hostelworld', 'Ctrip', 'Google Hotel Search', '其他 50+ 通路'],
  },
  en: {
    title: 'Real-time Sync',
    subtitle: 'Second-level sync of availability and bookings across major channels to prevent overbooking',
    lockedText: 'Real-time sync is a paid add-on, available on any plan. Not active yet.',
    buyMonthly: 'Add monthly $15',
    buyYearly: 'Add yearly $150',
    statusBadge: 'Active',
    eligibleNote: 'Real-time sync add-on is active',
    desc: 'We\'ll help you complete the channel setup. Once live, orders sync into your daily check-in sheet within seconds — no more manually checking each platform.',
    channelsLabel: 'Supported channels',
    footnote: 'Activation requires setup assistance — use your free setup credits or contact support, and we\'ll reach out to complete the connection.',
    addonNote: 'Covers 8 properties, extra per-property fee beyond that; activation fee waived on paid plans, $25 first-time on the free plan (yearly only).',
    channels: ['Booking.com', 'Airbnb', 'Agoda', 'Expedia', 'Hostelworld', 'Ctrip', 'Google Hotel Search', '50+ other channels'],
  },
  vi: {
    title: 'Đồng bộ tức thời',
    subtitle: 'Đồng bộ tình trạng phòng và đơn đặt theo giây trên các kênh lớn, tránh overbooking',
    lockedText: 'Đồng bộ tức thời là add-on mua thêm, áp dụng cho mọi gói, chưa kích hoạt.',
    buyMonthly: 'Mua theo tháng $15',
    buyYearly: 'Mua theo năm $150',
    statusBadge: 'Đã kích hoạt',
    eligibleNote: 'Add-on đồng bộ tức thời đang hoạt động',
    desc: 'Chúng tôi sẽ hỗ trợ bạn hoàn tất cài đặt kết nối kênh. Sau khi kích hoạt, đơn hàng sẽ đồng bộ vào bảng nhận phòng hàng ngày trong vài giây, không cần đối chiếu thủ công từng nền tảng.',
    channelsLabel: 'Kênh hỗ trợ',
    footnote: 'Việc kích hoạt cần hỗ trợ cài đặt — dùng hạn mức "hỗ trợ cài đặt" hoặc liên hệ hỗ trợ, chúng tôi sẽ chủ động liên hệ để hoàn tất kết nối.',
    addonNote: 'Bao gồm 8 phòng, vượt quá tính thêm mỗi phòng; miễn phí kích hoạt với gói trả phí, lần đầu $25 với gói miễn phí (chỉ trả theo năm).',
    channels: ['Booking.com', 'Airbnb', 'Agoda', 'Expedia', 'Hostelworld', 'Ctrip', 'Google Hotel Search', '50+ kênh khác'],
  },
}

export default function BookingSyncPage() {
  const t = useTranslations('Booking')
  const locale = useLocale() as Locale
  const copy = COPY[locale] ?? COPY['zh-TW']
  const [plan, setPlan] = useState<BookingPlan | null>(null)
  const [eligible, setEligible] = useState(false)
  const [buying, setBuying] = useState<string | null>(null)

  useEffect(() => {
    fetch('/api/booking/plan').then(r => r.json()).then(d => {
      setPlan(d.plan ?? 'free')
      // 閘門依「即時同步 add-on 是否生效」，與方案層級脫鉤
      setEligible(!!d.realtimeAddonActive)
    }).catch(() => { setPlan('free'); setEligible(false) })
  }, [])

  const buy = async (packageId: 'realtime_monthly' | 'realtime_yearly') => {
    setBuying(packageId)
    try {
      const res = await fetch('/api/billing/create-realtime-addon-checkout', {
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
      setBuying(null)
    }
  }

  if (plan == null) return <div className="p-6 text-gray-400 text-sm">{t('common.loading')}</div>

  return (
    <div className="p-4 md:p-6 pb-16 max-w-2xl space-y-5">
      <div>
        <h1 className="text-xl font-bold text-gray-900">{copy.title}</h1>
        <p className="text-sm text-gray-500 mt-0.5">{copy.subtitle}</p>
      </div>

      {!eligible ? (
        <div className="bg-white rounded-xl border p-5 space-y-3 text-center">
          <Lock className="h-8 w-8 mx-auto text-gray-300" />
          <p className="text-sm text-gray-600">{copy.lockedText}</p>
          <div className="flex items-center justify-center gap-2 flex-wrap">
            <button onClick={() => buy('realtime_yearly')} disabled={buying != null}
              className="inline-block px-4 py-2 rounded-lg text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40">
              {copy.buyYearly}
            </button>
            <button onClick={() => buy('realtime_monthly')} disabled={buying != null}
              className="inline-block px-4 py-2 rounded-lg text-sm font-semibold text-indigo-700 border border-indigo-200 hover:bg-indigo-50 disabled:opacity-40">
              {copy.buyMonthly}
            </button>
          </div>
          <p className="text-xs text-gray-400">{copy.addonNote}</p>
        </div>
      ) : (
        <div className="bg-white rounded-xl border p-5 space-y-4">
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-1 text-xs px-2.5 py-1 rounded-full bg-amber-50 text-amber-700 font-medium">
              <Zap className="h-3.5 w-3.5" />{copy.statusBadge}
            </span>
            <span className="text-xs text-gray-400">{copy.eligibleNote}</span>
          </div>
          <p className="text-sm text-gray-600">{copy.desc}</p>
          <div>
            <p className="text-xs font-medium text-gray-500 mb-2">{copy.channelsLabel}</p>
            <div className="flex flex-wrap gap-1.5">
              {copy.channels.map(c => (
                <span key={c} className="flex items-center gap-1 text-xs bg-gray-50 border rounded-lg px-2.5 py-1 text-gray-600">
                  <Check className="h-3 w-3 text-indigo-500" />{c}
                </span>
              ))}
            </div>
          </div>
          <p className="text-xs text-gray-400 border-t pt-3">{copy.footnote}</p>
        </div>
      )}
    </div>
  )
}
