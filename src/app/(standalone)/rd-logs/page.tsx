'use client'

import { useState, useEffect, useCallback, useMemo } from 'react'
import Link from 'next/link'
import { useTranslations, useLocale } from 'next-intl'
import {
  FlaskConical, Loader2, AlertCircle, RefreshCw, ScrollText, FileSpreadsheet, Plus, BookOpen,
  User, Pencil, Trash2, Search, Bot, NotebookPen, Beaker, ClipboardCheck, Library,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ExcelImportModal } from '@/components/common/ExcelImportModal'
import { AttachmentPicker, AttachmentList, LogAiAnalysis, LogTranslate, type LogAttachment } from '@/components/logs/LogAttachments'
import { LogProgressPanel } from '@/components/logs/LogProgressPanel'
import type { ImportColumn } from '@/lib/excel/universal-import'

const RD_LOGS_IMPORT_COLUMNS: ImportColumn[] = [
  { key: 'title', label: '日誌標題', required: true, example: '配方風味測試紀錄', aliases: ['title', '標題', '主題'] },
  { key: 'summary', label: '日誌內容', required: true, example: '甜度降5%，茶香明顯提升...', aliases: ['summary', '內容', '日誌內容', '說明'] },
  { key: 'date', label: '日期', example: '2026-03-01', aliases: ['date', '日期', '更新日期'] },
]

interface LogItem {
  id: string
  type: 'manual' | 'chat' | 'event'
  category: 'manual' | 'ai_chat' | 'recipe' | 'experiment' | 'sensory' | 'knowledge'
  title: string
  summary: string
  staff: string
  staffEmail?: string | null
  editable: boolean
  attachments?: LogAttachment[]
  ai_analysis?: string | null
  ai_analyzed_at?: string | null
  ai_analyzed_by?: string | null
  translations?: Record<string, { title: string; summary: string }>
  created_at: string
  updated_at?: string
}
interface LogData {
  items: LogItem[]; total: number; manualCount: number; chatCount: number; eventCount: number; days: number
  byStaff: { name: string; count: number }[]
}

const CAT: Record<LogItem['category'], { label: string; color: string; icon: typeof NotebookPen }> = {
  manual:     { label: '工作紀錄', color: 'bg-slate-100 text-slate-700 border-slate-200', icon: NotebookPen },
  ai_chat:    { label: 'AI 討論', color: 'bg-violet-100 text-violet-700 border-violet-200', icon: Bot },
  recipe:     { label: '配方', color: 'bg-emerald-100 text-emerald-700 border-emerald-200', icon: FlaskConical },
  experiment: { label: '實驗', color: 'bg-blue-100 text-blue-700 border-blue-200', icon: Beaker },
  sensory:    { label: '感官評測', color: 'bg-amber-100 text-amber-700 border-amber-200', icon: ClipboardCheck },
  knowledge:  { label: '知識庫', color: 'bg-cyan-100 text-cyan-700 border-cyan-200', icon: Library },
}
const DAYS = [7, 30, 90, 365]
const fmtTime = (iso: string) => new Date(iso).toLocaleString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

export default function RdLogsPage() {
  const t = useTranslations('RdLogs')
  const locale = useLocale()
  const [forbidden, setForbidden] = useState(false)
  const [data, setData] = useState<LogData | null>(null)
  const [loading, setLoading] = useState(true)
  const [days, setDays] = useState(30)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [showImport, setShowImport] = useState(false)
  const [tab, setTab] = useState<'all' | 'manual' | 'chat' | 'event'>('all')
  const [search, setSearch] = useState('')
  const [staffFilter, setStaffFilter] = useState('')

  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState('')
  const [title, setTitle] = useState('')
  const [summary, setSummary] = useState('')
  const [files, setFiles] = useState<LogAttachment[]>([])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await fetch('/api/rd/logs?days=' + days)
      if (r.status === 403) { setForbidden(true); return }
      setData(await r.json().catch(() => null))
    } finally { setLoading(false) }
  }, [days])
  useEffect(() => { load() }, [load])

  const regen = async () => {
    setBusy(true); setMsg('')
    const res = await fetch('/api/rd/logs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) })
    const d = await res.json().catch(() => ({}))
    setBusy(false); setMsg(res.ok ? t('updatedCount', { n: d.updated ?? 0 }) : (d.error ?? t('failed'))); load()
  }

  const closeForm = () => { setShowForm(false); setEditingId(''); setTitle(''); setSummary(''); setFiles([]) }
  const startEdit = (it: LogItem) => {
    setEditingId(it.id); setTitle(it.title); setSummary(it.summary); setFiles(it.attachments ?? []); setShowForm(true)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const save = async () => {
    if (!title.trim() && !summary.trim()) return
    setBusy(true)
    const res = await fetch('/api/rd/logs', {
      method: editingId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(editingId ? { id: editingId } : { action: 'create' }),
        title, summary,
        attachments: files.map(a => ({ path: a.path, name: a.name, type: a.type, size: a.size })),
      }),
    })
    setBusy(false)
    if (res.ok) { closeForm(); load() }
    else { const j = await res.json().catch(() => ({})); alert(j.error || t('createFailed')) }
  }

  const remove = async (id: string) => {
    if (!confirm('確定刪除這則日誌？附件也會一併刪除。')) return
    const res = await fetch('/api/rd/logs', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
    if (!res.ok) { const j = await res.json().catch(() => ({})); alert(j.error || '刪除失敗') }
    load()
  }

  const items = useMemo(() => (data?.items ?? []).filter(it => {
    if (tab !== 'all' && it.type !== tab) return false
    if (staffFilter && it.staff !== staffFilter) return false
    const q = search.trim().toLowerCase()
    if (q && ![it.title, it.summary, it.staff].some(v => v?.toLowerCase().includes(q))) return false
    return true
  }), [data?.items, tab, staffFilter, search])

  if (forbidden) return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="text-center space-y-2"><AlertCircle className="h-12 w-12 mx-auto text-amber-400" /><p className="font-semibold">{t('adminOnly')}</p></div>
    </div>
  )

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 pb-2 border-b border-gray-100">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-purple-100 flex items-center justify-center"><ScrollText className="h-5 w-5 text-purple-600" /></div>
          <div>
            <h1 className="text-2xl font-bold">{t('title')}</h1>
            <p className="text-sm text-gray-500">{t('subtitle')}</p>
          </div>
        </div>
        <div className="sm:ml-auto flex items-center gap-2 flex-wrap">
          <select value={days} onChange={e => setDays(Number(e.target.value))}
            className="h-9 rounded-lg border border-gray-200 bg-white px-3 text-sm text-gray-700">
            {DAYS.map(d => <option key={d} value={d}>近 {d} 天</option>)}
          </select>
          <LogProgressPanel scope="rd" />
          <Button size="sm" className="gap-1.5" onClick={() => (showForm ? closeForm() : setShowForm(true))}>
            <Plus className="h-4 w-4" />{t('newLog')}
          </Button>
          <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setShowImport(true)}>
            <FileSpreadsheet className="h-4 w-4 text-emerald-600" />{t('bulkImport')}
          </Button>
          <Button size="sm" variant="outline" className="gap-1.5" onClick={regen} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}更新 AI 討論摘要
          </Button>
          <Link href="/rd"><Button size="sm" variant="outline" className="gap-1.5"><FlaskConical className="h-4 w-4 text-purple-600" />{t('recipes')}</Button></Link>
          <Link href="/rd-ai"><Button size="sm" variant="outline" className="gap-1.5"><FlaskConical className="h-4 w-4 text-indigo-600" />{t('discussAi')}</Button></Link>
          <a href="/api/docs/rd-manual" target="_blank" rel="noreferrer"><Button size="sm" variant="outline" className="gap-1.5"><BookOpen className="h-4 w-4" />{t('manualDoc')}</Button></a>
        </div>
      </div>
      {msg && <div className="text-xs text-gray-500">{msg}</div>}

      {showForm && (
        <div className="rounded-2xl border border-purple-200 bg-purple-50/50 p-4 space-y-3">
          <h3 className="font-semibold text-sm">{editingId ? '修改研發日誌' : t('newLogTitle')}</h3>
          <Input placeholder={t('logTitlePlaceholder')} value={title} onChange={e => setTitle(e.target.value)} />
          <Textarea placeholder={t('logSummaryPlaceholder')} rows={5} value={summary} onChange={e => setSummary(e.target.value)} />
          <AttachmentPicker scope="rd" value={files} onChange={setFiles} />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={closeForm}>{t('cancel')}</Button>
            <Button size="sm" onClick={save} disabled={busy || (!title.trim() && !summary.trim())}>{t('save')}</Button>
          </div>
        </div>
      )}

      {showImport && (
        <ExcelImportModal
          title="批次匯入研發日誌"
          description="支援 .xlsx, .xls 與 .csv 檔案。請包含日誌標題與內容。"
          columns={RD_LOGS_IMPORT_COLUMNS}
          columnsNs="RdLogsImport"
          templateFilename="研發日誌範本"
          sheetName="研發日誌"
          onClose={() => setShowImport(false)}
          onSuccess={load}
          onSubmit={async rows => {
            const res = await fetch('/api/rd/logs/bulk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rows }),
            })
            return await res.json()
          }}
        />
      )}

      {loading || !data ? <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div> : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              ['總日誌與事件', data.total, 'text-gray-900'],
              ['工作紀錄', data.manualCount, 'text-slate-700'],
              ['AI 討論', data.chatCount, 'text-violet-700'],
              ['研發事件', data.eventCount, 'text-blue-700'],
            ].map(([label, n, cls]) => (
              <div key={String(label)} className="rounded-xl border border-gray-200/80 bg-white p-4 shadow-sm">
                <div className="text-xs text-gray-500 font-medium">{label}</div>
                <div className={`mt-1 text-2xl font-bold ${cls}`}>{n}</div>
              </div>
            ))}
          </div>

          {data.byStaff.length > 0 && (
            <div className="bg-white rounded-xl border border-gray-100 p-3.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-gray-500">人員／來源篩選</span>
                {staffFilter && <button onClick={() => setStaffFilter('')} className="text-xs text-purple-600 hover:underline">清除</button>}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {data.byStaff.map(p => (
                  <button key={p.name} onClick={() => setStaffFilter(staffFilter === p.name ? '' : p.name)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs ${staffFilter === p.name ? 'bg-purple-600 text-white' : 'bg-gray-50 text-gray-700 hover:bg-gray-100 border border-gray-100'}`}>
                    {p.name}<span className="text-[10px] opacity-70">{p.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
            <div className="flex items-center p-1 bg-gray-100 rounded-xl gap-1 text-xs">
              {([['all', `全部 (${data.total})`], ['manual', `工作紀錄 (${data.manualCount})`], ['chat', `AI 討論 (${data.chatCount})`], ['event', `研發事件 (${data.eventCount})`]] as const).map(([k, label]) => (
                <button key={k} onClick={() => setTab(k)}
                  className={`px-3 py-1.5 rounded-lg font-medium ${tab === k ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900'}`}>{label}</button>
              ))}
            </div>
            <div className="relative flex-1 sm:max-w-xs">
              <Search className="h-4 w-4 absolute left-3 top-2.5 text-gray-400" />
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder="搜尋人員、標題或內容…"
                className="w-full h-9 pl-9 pr-3 rounded-lg border border-gray-200 bg-white text-sm" />
            </div>
          </div>

          {items.length === 0 ? <div className="rounded-2xl border border-dashed border-gray-200 bg-white py-14 text-center text-sm text-gray-400">{t('empty')}</div> : (
            <div className="space-y-2.5">
              {items.map(it => {
                const c = CAT[it.category] ?? CAT.manual
                const Icon = c.icon
                const edited = it.type === 'manual' && it.updated_at && new Date(it.updated_at).getTime() - new Date(it.created_at).getTime() > 60_000
                return (
                  <div key={it.id} className="group rounded-xl border border-gray-200/80 bg-white p-4 shadow-sm hover:border-purple-200">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-2 flex-wrap min-w-0">
                        <span className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md border ${c.color}`}><Icon className="h-3 w-3" />{c.label}</span>
                        <span className="font-semibold text-sm text-gray-900">{it.title || t('untitled')}</span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="inline-flex items-center gap-1 text-xs text-purple-700 bg-purple-50 px-2 py-0.5 rounded-full font-medium"><User className="h-3 w-3" />{it.staff}{it.staffEmail && it.staffEmail !== it.staff && <span className="font-normal text-purple-500/80">· {it.staffEmail}</span>}</span>
                        <span className="text-xs text-gray-400" title={edited ? `修改於 ${fmtTime(it.updated_at!)}` : undefined}>
                          {fmtTime(it.created_at)}{edited ? '（已修改）' : ''}
                        </span>
                        {it.editable && (
                          <>
                            <button onClick={() => startEdit(it)} title="修改" className="text-gray-400 hover:text-purple-600 p-0.5"><Pencil className="h-3.5 w-3.5" /></button>
                            <button onClick={() => remove(it.id)} title="刪除" className="text-gray-400 hover:text-red-500 p-0.5"><Trash2 className="h-3.5 w-3.5" /></button>
                          </>
                        )}
                      </div>
                    </div>
                    {it.summary && <div className="mt-2 text-sm text-gray-600 whitespace-pre-wrap leading-relaxed">{it.summary}</div>}
                    <AttachmentList items={it.attachments} />
                    {it.summary && (
                      <LogTranslate scope="rd" id={it.id} title={it.title} summary={it.summary} target={locale} cached={it.translations?.[locale]} />
                    )}
                    {it.type === 'manual' && (
                      <LogAiAnalysis scope="rd" id={it.id} analysis={it.ai_analysis} at={it.ai_analyzed_at} by={it.ai_analyzed_by} onDone={load} />
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}
