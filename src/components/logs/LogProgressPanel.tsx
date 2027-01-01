'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Loader2, Users, X, Sparkles, CheckCircle2, Clock, Repeat, Lightbulb, TrendingUp } from 'lucide-react'
import type { ProgressEmployee, ProgressResult } from '@/lib/logs/progress'

interface ReportMeta { id: string; period_from: string; period_to: string; lang: string; created_by_name: string | null; created_at: string }
interface Report extends ReportMeta { result: ProgressResult }

const ymd = (d: Date) => new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10)
const PROGRESS_CLS: Record<ProgressEmployee['progress'], string> = {
  improving: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  steady: 'bg-sky-50 text-sky-700 border-sky-200',
  stagnant: 'bg-red-50 text-red-700 border-red-200',
  insufficient: 'bg-gray-50 text-gray-600 border-gray-200',
}

function Section({ icon, title, items, cls }: { icon: React.ReactNode; title: string; items: string[]; cls: string }) {
  if (!items.length) return null
  return (
    <div>
      <div className={`flex items-center gap-1 text-xs font-semibold ${cls}`}>{icon}{title}（{items.length}）</div>
      <ul className="mt-1 space-y-0.5 text-sm text-gray-700 list-disc pl-5">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </div>
  )
}

function EmployeeCard({ e }: { e: ProgressEmployee }) {
  const t = useTranslations('LogProgress')
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-gray-900">{e.name}</span>
        <span className={`text-[11px] px-2 py-0.5 rounded-full border ${PROGRESS_CLS[e.progress]}`}>{t(`progress_${e.progress}`)}</span>
        <span className="ml-auto text-xs text-gray-500">
          {t('stats', { logs: e.stats.logs, days: e.stats.days, chars: e.stats.avg_chars })}
          {e.stats.repeats > 0 && <span className="text-red-600">・{t('statsRepeat', { n: e.stats.repeats })}</span>}
        </span>
      </div>
      {e.progress_note && <p className="text-sm text-gray-600">{e.progress_note}</p>}
      <div className="grid sm:grid-cols-2 gap-3">
        <Section icon={<CheckCircle2 className="h-3.5 w-3.5" />} title={t('completed')} items={e.completed} cls="text-emerald-700" />
        <Section icon={<Clock className="h-3.5 w-3.5" />} title={t('inProgress')} items={e.in_progress} cls="text-sky-700" />
        <Section icon={<TrendingUp className="h-3.5 w-3.5" />} title={t('newWork')} items={e.new_work} cls="text-indigo-700" />
        <Section icon={<Repeat className="h-3.5 w-3.5" />} title={t('repeated')} items={e.repeated} cls="text-red-700" />
      </div>
      <Section icon={<Lightbulb className="h-3.5 w-3.5" />} title={t('suggestions')} items={e.suggestions} cls="text-amber-700" />
      <button type="button" onClick={() => setOpen(v => !v)} className="text-xs text-indigo-600 hover:underline">
        {open ? t('hideLogs') : t('showLogs', { n: e.logs.length })}
      </button>
      {open && (
        <table className="w-full text-xs">
          <thead><tr className="text-left text-gray-500 border-b"><th className="py-1 pr-2">{t('date')}</th><th className="pr-2">{t('logTitle')}</th><th className="pr-2 text-right">{t('similarity')}</th><th>{t('similarTo')}</th></tr></thead>
          <tbody>{e.logs.map(l => (
            <tr key={l.id} className={`border-b last:border-0 ${l.similar_to ? 'bg-red-50' : ''}`}>
              <td className="py-1 pr-2 whitespace-nowrap text-gray-500">{l.date}</td>
              <td className="pr-2">{l.title || '—'}</td>
              <td className={`pr-2 text-right tabular-nums ${l.similar_to ? 'text-red-600 font-medium' : 'text-gray-400'}`}>{Math.round(l.sim * 100)}%</td>
              <td className="text-gray-500">{l.similar_to ? `${l.similar_to.date}「${l.similar_to.title}」` : '—'}</td>
            </tr>))}
          </tbody>
        </table>
      )}
    </div>
  )
}

// 主管用：彙整員工一段期間的日誌，分析完成事項、重複內容與進展
export function LogProgressPanel({ scope }: { scope: 'rd' | 'marketing' }) {
  const t = useTranslations('LogProgress')
  const locale = useLocale()
  const [canView, setCanView] = useState(false)
  const [open, setOpen] = useState(false)
  const [reports, setReports] = useState<ReportMeta[]>([])
  const [report, setReport] = useState<Report | null>(null)
  const [from, setFrom] = useState(() => ymd(new Date(Date.now() - 29 * 86400_000)))
  const [to, setTo] = useState(() => ymd(new Date()))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const loadList = useCallback(async () => {
    const res = await fetch(`/api/logs/progress?scope=${scope}`)
    const j = await res.json().catch(() => ({}))
    setCanView(!!j.canView)
    setReports(j.reports ?? [])
  }, [scope])
  useEffect(() => { void loadList() }, [loadList])

  const openReport = async (id: string) => {
    if (!id) return
    setErr('')
    const res = await fetch(`/api/logs/progress?scope=${scope}&id=${id}`)
    const j = await res.json().catch(() => ({}))
    if (res.ok) setReport(j.report); else setErr(j.error || t('loadFailed'))
  }

  const generate = async () => {
    setBusy(true); setErr('')
    try {
      const lang = locale === 'vi' ? 'vi' : locale === 'en' ? 'en' : 'zh-TW'
      const res = await fetch('/api/logs/progress', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, from, to, lang }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error || t('failed')); return }
      setReport(j.report)
      void loadList()
    } finally { setBusy(false) }
  }

  if (!canView) return null
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 h-9 px-3 rounded-md border border-indigo-200 bg-indigo-50 text-sm font-medium text-indigo-700 hover:bg-indigo-100">
        <Users className="h-4 w-4" />{t('button')}
      </button>
      {open && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center overflow-y-auto p-4" onClick={() => setOpen(false)}>
          <div className="w-full max-w-4xl bg-gray-50 rounded-2xl shadow-xl my-8" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2 px-5 py-3 border-b bg-white rounded-t-2xl">
              <Users className="h-5 w-5 text-indigo-600" />
              <h2 className="font-bold text-gray-900">{t('title')}</h2>
              <button type="button" onClick={() => setOpen(false)} className="ml-auto p-1 rounded hover:bg-gray-100" aria-label="close"><X className="h-5 w-5" /></button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-xs text-gray-500">{t('desc')}</p>
              <div className="flex flex-wrap items-center gap-2">
                <input type="date" value={from} max={to} onChange={e => setFrom(e.target.value)} className="h-9 rounded-lg border border-gray-200 bg-white px-2 text-sm" />
                <span className="text-gray-400">～</span>
                <input type="date" value={to} min={from} onChange={e => setTo(e.target.value)} className="h-9 rounded-lg border border-gray-200 bg-white px-2 text-sm" />
                <button type="button" onClick={generate} disabled={busy}
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-md bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-700 disabled:opacity-50">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}{busy ? t('generating') : t('generate')}
                </button>
                {reports.length > 0 && (
                  <select value={report?.id ?? ''} onChange={e => openReport(e.target.value)} className="h-9 rounded-lg border border-gray-200 bg-white px-2 text-sm sm:ml-auto max-w-full">
                    <option value="">{t('history')}</option>
                    {reports.map(r => (
                      <option key={r.id} value={r.id}>{r.period_from} ～ {r.period_to}（{new Date(r.created_at).toLocaleDateString(locale)}{r.created_by_name ? ` · ${r.created_by_name}` : ''}）</option>
                    ))}
                  </select>
                )}
              </div>
              {err && <p className="text-sm text-red-600">{err}</p>}
              {report && (
                <div className="space-y-3">
                  <div className="rounded-xl border border-indigo-200 bg-white p-4">
                    <div className="text-xs text-gray-500 mb-1">{t('period', { from: report.period_from, to: report.period_to, n: report.result.employees.length })}</div>
                    <p className="text-sm text-gray-800 whitespace-pre-wrap">{report.result.team_summary || '—'}</p>
                  </div>
                  {report.result.employees.map(e => <EmployeeCard key={e.key} e={e} />)}
                  <p className="text-[11px] text-gray-400">{t('footnote')}</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
