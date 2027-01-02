'use client'
/** 行銷 Email 寄送追蹤：送達／開信／點擊／退信（由 Resend webhook 回寫） */
import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { RefreshCw } from 'lucide-react'

type Row = {
  id: string; email: string; name: string | null; subject: string | null; status: string; error: string | null
  open_count: number; click_count: number; last_link: string | null; created_at: string
}
type Stats = { total: number; failed: number; delivered: number; opened: number; clicked: number; bounced: number }

const BADGE: Record<string, string> = {
  sent: 'bg-gray-100 text-gray-600', delayed: 'bg-amber-50 text-amber-700', delivered: 'bg-blue-50 text-blue-700',
  opened: 'bg-emerald-50 text-emerald-700', clicked: 'bg-violet-50 text-violet-700',
  bounced: 'bg-red-50 text-red-600', complained: 'bg-red-50 text-red-600', failed: 'bg-red-50 text-red-600', suppressed: 'bg-red-50 text-red-600',
}

export default function EmailTracking({ refreshKey = 0 }: { refreshKey?: number }) {
  const t = useTranslations('EmailTrack')
  const [items, setItems] = useState<Row[]>([])
  const [stats, setStats] = useState<Stats | null>(null)
  const [filter, setFilter] = useState<string>('all')
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await fetch('/api/marketing/email-sends?days=30')
      const d = await r.json()
      if (r.ok) { setItems(d.items ?? []); setStats(d.stats ?? null) }
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load, refreshKey])

  if (!stats || stats.total === 0) return null
  const pct = (n: number) => (stats.total - stats.failed > 0 ? Math.round((n / (stats.total - stats.failed)) * 100) : 0)
  const shown = items.filter(r =>
    filter === 'all' ? true
      : filter === 'opened' ? ['opened', 'clicked'].includes(r.status)
      : filter === 'bad' ? ['failed', 'bounced', 'complained', 'suppressed'].includes(r.status)
      : r.status === filter)

  const cards: { key: string; label: string; value: string }[] = [
    { key: 'all', label: t('sent'), value: String(stats.total - stats.failed) },
    { key: 'delivered', label: t('delivered'), value: `${stats.delivered}（${pct(stats.delivered)}%）` },
    { key: 'opened', label: t('opened'), value: `${stats.opened}（${pct(stats.opened)}%）` },
    { key: 'clicked', label: t('clicked'), value: `${stats.clicked}（${pct(stats.clicked)}%）` },
    { key: 'bad', label: t('bad'), value: String(stats.failed + stats.bounced) },
  ]

  return (
    <div className="p-4 rounded-xl border space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-semibold">{t('title')}</div>
          <div className="text-[10px] text-gray-400">{t('hint')}</div>
        </div>
        <button type="button" onClick={load} className="p-1.5 rounded-lg hover:bg-gray-50 text-gray-500" aria-label={t('refresh')}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>
      <div className="grid grid-cols-5 gap-1.5">
        {cards.map(c => (
          <button key={c.key} type="button" onClick={() => setFilter(c.key)}
            className={`rounded-lg border px-1.5 py-2 text-center ${filter === c.key ? 'border-blue-400 bg-blue-50' : 'hover:bg-gray-50'}`}>
            <div className="text-xs font-semibold">{c.value}</div>
            <div className="text-[10px] text-gray-500">{c.label}</div>
          </button>
        ))}
      </div>
      <div className="max-h-72 overflow-y-auto divide-y">
        {shown.map(r => (
          <div key={r.id} className="py-1.5 flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs truncate">{r.name || r.email}</div>
              <div className="text-[10px] text-gray-400 truncate">{r.email} · {new Date(r.created_at).toLocaleString()}</div>
              {r.error && <div className="text-[10px] text-red-500 break-all">{r.error}</div>}
              {r.last_link && <div className="text-[10px] text-violet-600 truncate">{t('lastLink')}{r.last_link}</div>}
            </div>
            <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-medium ${BADGE[r.status] ?? BADGE.sent}`}>
              {t(`st.${r.status}`)}{r.open_count > 1 ? ` ×${r.open_count}` : ''}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
