'use client'

// 名單蒐集（只抓名單模式）：Google 地圖店家＋官網聯絡方式，寫入潛在客戶名單主檔並去重
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowLeft, Download, Loader2, PhoneCall, Search, Users } from 'lucide-react'
import { LEAD_COUNT_OPTIONS } from '@/lib/marketing/leads-shared'
import { googleCustomerMatchCsv, metaCustomerListCsv } from '@/lib/marketing/ad-audience-export'

type LeadRequest = { query: string; state: string; found?: number; added?: number; error?: string }
type Job = { id: string; status: string; added: number; duplicated: number; requests: LeadRequest[]; created_at: string }
type Cursor = { query_key: string; next_skip: number; total_found: number }
type Org = {
  id: string; name: string; address?: string; phone_normalized?: string; search_count?: number; first_seen_at?: string
  raw?: { phone?: string; email?: string; emails?: string[]; facebook?: string; instagram?: string; line?: string; website?: string }
}
type Filter = 'all' | 'email' | 'social' | 'phone'

const LANGS = [
  { value: 'zh-TW', label: '繁體中文' },
  { value: 'en', label: 'English' },
  { value: 'vi', label: 'Tiếng Việt' },
]

function csvCell(v: unknown) {
  const s = v == null ? '' : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export default function LeadsPage() {
  const t = useTranslations('Leads')
  const locale = useLocale()
  const [keywords, setKeywords] = useState('')
  const [location, setLocation] = useState('')
  const [count, setCount] = useState<number>(100)
  const [language, setLanguage] = useState(locale === 'en' || locale === 'vi' ? locale : 'zh-TW')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [job, setJob] = useState<Job | null>(null)
  const [cursors, setCursors] = useState<Cursor[]>([])
  const [orgs, setOrgs] = useState<Org[]>([])
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const loadAll = useCallback(async () => {
    const [jr, or] = await Promise.all([
      fetch('/api/marketing/leads').then(r => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/marketing/prospect-orgs').then(r => (r.ok ? r.json() : null)).catch(() => null),
    ])
    if (jr) {
      setCursors(jr.cursors ?? [])
      const latest = (jr.jobs ?? [])[0] as Job | undefined
      if (latest) setJob(prev => prev ?? latest)
    }
    if (or) setOrgs(or.orgs ?? [])
  }, [])

  const poll = useCallback(async (id: string) => {
    const r = await fetch(`/api/marketing/leads?id=${id}`).catch(() => null)
    const d = r ? await r.json().catch(() => null) : null
    if (d?.job) setJob(d.job)
    if (d?.job && (d.job.status === 'running' || d.job.status === 'processing')) {
      timer.current = setTimeout(() => poll(id), 6000)
    } else {
      loadAll()
    }
  }, [loadAll])

  useEffect(() => {
    let alive = true
    loadAll().then(() => { if (!alive) return })
    return () => { alive = false; if (timer.current) clearTimeout(timer.current) }
  }, [loadAll])

  // 進到頁面時若最近任務仍在跑，繼續輪詢
  const resumedFor = useRef<string | null>(null)
  useEffect(() => {
    if (job && (job.status === 'running' || job.status === 'processing') && resumedFor.current !== job.id) {
      resumedFor.current = job.id
      timer.current = setTimeout(() => poll(job.id), 3000)
    }
  }, [job, poll])

  async function start() {
    setError('')
    setBusy(true)
    try {
      const r = await fetch('/api/marketing/leads', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keywords, location, count, language }),
      })
      const d = await r.json().catch(() => ({ error: t('errServer') }))
      if (!r.ok) throw new Error(d.error || t('errServer'))
      resumedFor.current = d.job.id
      setJob(d.job)
      if (d.job.status === 'running') timer.current = setTimeout(() => poll(d.job.id), 6000)
      else loadAll()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const shown = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return orgs.filter(o => {
      const r = o.raw ?? {}
      if (filter === 'email' && !(r.email || r.emails?.length)) return false
      if (filter === 'social' && !(r.facebook || r.instagram || r.line)) return false
      if (filter === 'phone' && !(o.phone_normalized || r.phone)) return false
      if (kw && ![o.name, o.address, r.email].some(v => v?.toLowerCase().includes(kw))) return false
      return true
    })
  }, [orgs, filter, q])

  function exportCsv() {
    const head = [t('colName'), t('colPhone'), t('colEmail'), 'Facebook', 'Instagram', 'LINE', t('colWebsite'), t('colAddress'), t('colFirst'), t('colCount')]
    const rows = shown.map(o => {
      const r = o.raw ?? {}
      return [o.name, r.phone ?? o.phone_normalized, (r.emails?.length ? r.emails.join(' ') : r.email), r.facebook, r.instagram, r.line,
        r.website, o.address, o.first_seen_at?.slice(0, 10), o.search_count]
    })
    const csv = '﻿' + [head, ...rows].map(row => row.map(csvCell).join(',')).join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `leads-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  // 匯出廣告平台客戶名單（只含 Email／電話，不加 BOM，避免標題欄名稱被誤判）
  function exportAudience(kind: 'google' | 'meta') {
    const leads = shown.map(o => ({ email: o.raw?.email, emails: o.raw?.emails, phoneE164: o.phone_normalized }))
    const { csv, count } = kind === 'google' ? googleCustomerMatchCsv(leads) : metaCustomerListCsv(leads)
    if (count === 0) { setError(t('audienceEmpty')); return }
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${kind === 'google' ? 'google-customer-match' : 'meta-customer-list'}-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  // 同步到 Meta 自訂廣告受眾
  const [metaOpen, setMetaOpen] = useState(false)
  const [metaAudiences, setMetaAudiences] = useState<{ id: string; name: string; approximate_count_lower_bound?: number }[]>([])
  const [metaTarget, setMetaTarget] = useState('')
  const [metaName, setMetaName] = useState('')
  const [metaBusy, setMetaBusy] = useState(false)
  const [metaMsg, setMetaMsg] = useState('')
  async function openMeta() {
    setMetaOpen(true)
    setMetaMsg('')
    const r = await fetch('/api/marketing/leads/meta-audience').catch(() => null)
    const d = r ? await r.json().catch(() => ({ error: t('errServer') })) : { error: t('errServer') }
    if (r?.ok) setMetaAudiences(d.audiences ?? [])
    else setMetaMsg(d.error ?? t('errServer'))
  }
  async function syncMeta() {
    setMetaBusy(true)
    setMetaMsg('')
    try {
      const r = await fetch('/api/marketing/leads/meta-audience', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: shown.map(o => o.id), audienceId: metaTarget || undefined, name: metaName }),
      })
      const d = await r.json().catch(() => ({ error: t('errServer') }))
      setMetaMsg(r.ok ? t('metaDone', { sent: d.sent, received: d.received }) : (d.error ?? t('errServer')))
    } finally {
      setMetaBusy(false)
    }
  }

  const running = job && (job.status === 'running' || job.status === 'processing')

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="max-w-6xl mx-auto px-4 py-6 space-y-5">
        <div className="flex items-center gap-3">
          <a href="/marketing-auto" className="p-2 rounded-lg hover:bg-gray-100 text-gray-500"><ArrowLeft className="h-4 w-4" /></a>
          <Users className="h-5 w-5 text-blue-600" />
          <div>
            <h1 className="font-bold text-lg text-gray-900">{t('title')}</h1>
            <p className="text-xs text-gray-500">{t('desc')}</p>
          </div>
          <a href="/marketing-auto/outreach"
            className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-200 text-emerald-700 text-xs font-semibold hover:bg-emerald-50">
            {t('outreach')}
          </a>
        </div>

        <div className="bg-white rounded-2xl border p-5 space-y-4">
          <label className="block text-xs font-semibold text-gray-700">
            {t('keywords')}
            <textarea rows={2} value={keywords} onChange={e => setKeywords(e.target.value)} placeholder={t('keywordsPh')}
              className="mt-1 w-full px-3 py-2 rounded-xl border text-sm outline-none focus:border-blue-400" />
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="block text-xs font-semibold text-gray-700">
              {t('location')}
              <input value={location} onChange={e => setLocation(e.target.value)} placeholder={t('locationPh')}
                className="mt-1 w-full px-3 py-2 rounded-xl border text-sm outline-none focus:border-blue-400" />
            </label>
            <label className="block text-xs font-semibold text-gray-700">
              {t('count')}
              <select value={count} onChange={e => setCount(Number(e.target.value))} className="mt-1 w-full px-3 py-2 rounded-xl border text-sm bg-white">
                {LEAD_COUNT_OPTIONS.map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <label className="block text-xs font-semibold text-gray-700">
              {t('language')}
              <select value={language} onChange={e => setLanguage(e.target.value)} className="mt-1 w-full px-3 py-2 rounded-xl border text-sm bg-white">
                {LANGS.map(l => <option key={l.value} value={l.value}>{l.label}</option>)}
              </select>
            </label>
          </div>
          <div className="text-[11px] text-gray-500 space-y-0.5">
            <p>{t('noDupNote')}</p>
            <p>{t('billingNote')}</p>
            <p className="text-amber-600">{t('legal')}</p>
            <p>{t('audienceNote')}</p>
          </div>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <button onClick={start} disabled={busy || !!running || !keywords.trim()}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold disabled:opacity-50">
            {busy || running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
            {busy ? t('starting') : t('start')}
          </button>

          {job && (
            <div className="rounded-xl bg-blue-50 border border-blue-100 p-3 text-xs space-y-1">
              {running
                ? <p className="text-blue-700 flex items-center gap-1.5"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t('running')}</p>
                : <p className="text-emerald-700 font-semibold">{t('done', { added: job.added, duplicated: job.duplicated })}</p>}
              {job.requests.map((r, i) => (
                r.state === 'exhausted' ? <p key={i} className="text-amber-700">{t('exhausted', { query: r.query })}</p>
                  : r.state === 'failed' ? <p key={i} className="text-red-600">{t('failed', { query: r.query, error: r.error ?? '' })}</p>
                  : null
              ))}
            </div>
          )}

          {cursors.length > 0 && (
            <div className="text-[11px] text-gray-500">
              <p className="font-semibold text-gray-600">{t('cursorTitle')}</p>
              {cursors.slice(0, 8).map(c => (
                <p key={c.query_key}>{t('cursorRow', { query: c.query_key, next: c.next_skip, total: c.total_found })}</p>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white rounded-2xl border p-5 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-bold text-sm text-gray-900 mr-auto">{t('listTitle', { n: orgs.length })}</h2>
            <input value={q} onChange={e => setQ(e.target.value)} placeholder={t('search')}
              className="px-3 py-1.5 rounded-lg border text-xs outline-none focus:border-blue-400" />
            <select value={filter} onChange={e => setFilter(e.target.value as Filter)} className="px-2 py-1.5 rounded-lg border text-xs bg-white">
              <option value="all">{t('filterAll')}</option>
              <option value="email">{t('filterEmail')}</option>
              <option value="social">{t('filterSocial')}</option>
              <option value="phone">{t('filterPhone')}</option>
            </select>
            <button onClick={exportCsv} disabled={shown.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold hover:bg-gray-50 disabled:opacity-50">
              <Download className="h-3.5 w-3.5" />{t('exportCsv')}
            </button>
            <button onClick={() => exportAudience('meta')} disabled={shown.length === 0} title={t('audienceHint')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold hover:bg-gray-50 disabled:opacity-50">
              <Download className="h-3.5 w-3.5" />{t('exportMeta')}
            </button>
            <button onClick={openMeta} disabled={shown.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-50">
              {t('metaSync')}
            </button>
            <button onClick={() => exportAudience('google')} disabled={shown.length === 0} title={t('audienceHint')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold hover:bg-gray-50 disabled:opacity-50">
              <Download className="h-3.5 w-3.5" />{t('exportGoogle')}
            </button>
            <a href="/prospect-call" className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold">
              <PhoneCall className="h-3.5 w-3.5" />{t('openCall')}
            </a>
          </div>
          {metaOpen && (
            <div className="rounded-xl border border-blue-200 bg-blue-50 p-3 space-y-2 text-xs">
              <p className="font-semibold text-blue-800">{t('metaTitle', { n: shown.length })}</p>
              <div className="flex flex-wrap items-center gap-2">
                <select value={metaTarget} onChange={e => setMetaTarget(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white">
                  <option value="">{t('metaNew')}</option>
                  {metaAudiences.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
                {!metaTarget && (
                  <input value={metaName} onChange={e => setMetaName(e.target.value)} placeholder={t('metaNamePh')}
                    className="px-2 py-1.5 rounded-lg border bg-white" />
                )}
                <button onClick={syncMeta} disabled={metaBusy} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 text-white font-semibold disabled:opacity-50">
                  {metaBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{t('metaUpload')}
                </button>
                <button onClick={() => setMetaOpen(false)} className="px-2 py-1.5 text-gray-500">{t('metaClose')}</button>
              </div>
              <p className="text-gray-500">{t('metaNote')}</p>
              {metaMsg && <p className="text-blue-800">{metaMsg}</p>}
            </div>
          )}
          {shown.length === 0 ? (
            <p className="text-xs text-gray-400 py-6 text-center">{t('empty')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-gray-500 border-b">
                    <th className="py-2 pr-3">{t('colName')}</th>
                    <th className="py-2 pr-3">{t('colPhone')}</th>
                    <th className="py-2 pr-3">{t('colEmail')}</th>
                    <th className="py-2 pr-3">{t('colSocial')}</th>
                    <th className="py-2 pr-3">{t('colAddress')}</th>
                    <th className="py-2 pr-3 text-right">{t('colCount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.slice(0, 500).map(o => {
                    const r = o.raw ?? {}
                    return (
                      <tr key={o.id} className="border-b last:border-0 align-top">
                        <td className="py-2 pr-3 font-medium text-gray-800">
                          {r.website ? <a href={r.website} target="_blank" rel="noopener noreferrer" className="hover:underline">{o.name}</a> : o.name}
                        </td>
                        <td className="py-2 pr-3 whitespace-nowrap">{r.phone ?? o.phone_normalized ?? ''}</td>
                        <td className="py-2 pr-3">{(r.emails?.length ? r.emails : r.email ? [r.email] : []).map(e => <div key={e}>{e}</div>)}</td>
                        <td className="py-2 pr-3 space-x-2 whitespace-nowrap">
                          {r.facebook && <a href={r.facebook} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">FB</a>}
                          {r.instagram && <a href={r.instagram} target="_blank" rel="noopener noreferrer" className="text-pink-600 hover:underline">IG</a>}
                          {r.line && <a href={r.line} target="_blank" rel="noopener noreferrer" className="text-green-600 hover:underline">LINE</a>}
                        </td>
                        <td className="py-2 pr-3 text-gray-500">{o.address ?? ''}</td>
                        <td className="py-2 pr-3 text-right">{o.search_count ?? 1}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
