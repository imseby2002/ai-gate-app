'use client'

// 門市工作回報管理：設定固定工作（每日／每週／每月），查看員工勾選完成與照片並審核
import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Loader2, Plus, Pencil, Trash2, CheckCircle2, Circle, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { addDays } from '@/lib/shift/time'
import type { Frequency, WorkTask } from '@/lib/shift/work-tasks'

interface ReportItem {
  task: WorkTask; period_start: string; due: string
  submission: null | {
    id: string; employee_name: string; note: string; status: 'submitted' | 'approved' | 'rejected'
    review_note: string; created_at: string; photo_urls: string[]
  }
}

const vnToday = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
const inputCls = 'h-9 px-2 rounded-md border text-sm bg-white dark:bg-gray-900'
const EMPTY = { title: '', description: '', frequency: 'daily' as Frequency, weekday: 1, month_day: 31, require_photo: true, min_photos: 1, sort: 0, active: true }
type Draft = typeof EMPTY & { id?: string }

export function WorkTasksAdmin({ store }: { store: string }) {
  const t = useTranslations('WorkTasks')
  const [view, setView] = useState<'report' | 'setup'>('report')
  return (
    <div className="space-y-3">
      <div className="flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-900 p-1 w-fit">
        {(['report', 'setup'] as const).map(v => (
          <button key={v} onClick={() => setView(v)} className={`px-3 py-1.5 rounded-md text-sm ${view === v ? 'bg-white dark:bg-gray-800 shadow-sm font-medium' : 'text-gray-500'}`}>
            {v === 'report' ? t('viewReport') : t('viewSetup')}
          </button>
        ))}
      </div>
      {view === 'report' ? <Reports store={store} /> : <Setup store={store} />}
    </div>
  )
}

function useLabels() {
  const t = useTranslations('WorkTasks')
  const wd = [t('wd0'), t('wd1'), t('wd2'), t('wd3'), t('wd4'), t('wd5'), t('wd6')]
  const freq = (task: Pick<WorkTask, 'frequency' | 'weekday' | 'month_day'>) =>
    task.frequency === 'weekly' ? t('freqWeeklyOn', { day: wd[task.weekday ?? 0] })
      : task.frequency === 'monthly' ? (task.month_day && task.month_day < 29 ? t('freqMonthlyOn', { day: task.month_day }) : t('freqMonthlyEnd'))
        : t('freqDaily')
  return { t, wd, freq }
}

function Reports({ store }: { store: string }) {
  const { t, freq } = useLabels()
  const [date, setDate] = useState(vnToday())
  const [items, setItems] = useState<ReportItem[] | null>(null)
  const [photo, setPhoto] = useState<string | null>(null)
  const load = useCallback(async () => {
    const r = await fetch(`/api/shift/tasks/reports?store=${encodeURIComponent(store)}&date=${date}`)
    const d = r.ok ? await r.json() : { items: [] }
    setItems(d.items ?? [])
  }, [store, date])
  useEffect(() => { load() }, [load])

  async function review(id: string, status: 'approved' | 'rejected' | 'submitted') {
    let review_note = ''
    if (status === 'rejected') {
      const n = prompt(t('rejectReason'))
      if (n === null) return
      review_note = n
    }
    const r = await fetch('/api/shift/tasks/reports', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status, review_note }) })
    if (!r.ok) { alert((await r.json().catch(() => ({}))).error ?? t('failed')); return }
    load()
  }

  const done = items?.filter(i => i.submission && i.submission.status !== 'rejected').length ?? 0
  return (
    <Card className="p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={() => setDate(d => addDays(d, -1))} className="h-9 w-9 rounded-md border flex items-center justify-center"><ChevronLeft className="h-4 w-4" /></button>
        <input type="date" value={date} onChange={e => e.target.value && setDate(e.target.value)} className={inputCls} />
        <button onClick={() => setDate(d => addDays(d, 1))} className="h-9 w-9 rounded-md border flex items-center justify-center"><ChevronRight className="h-4 w-4" /></button>
        {date !== vnToday() && <Button size="sm" variant="ghost" onClick={() => setDate(vnToday())}>{t('today')}</Button>}
        {items && items.length > 0 && <span className="ml-auto text-sm font-semibold">{t('progress', { done, total: items.length })}</span>}
      </div>
      {!items ? <Loader2 className="h-5 w-5 animate-spin text-gray-400" />
        : items.length === 0 ? <p className="text-sm text-gray-500 py-6 text-center">{t('noTasks')}</p>
          : (
            <div className="divide-y">
              {items.map(i => {
                const s = i.submission
                const ok = !!s && s.status !== 'rejected'
                return (
                  <div key={i.task.id} className="py-3 flex gap-3">
                    {ok ? <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5" /> : <Circle className={`h-5 w-5 shrink-0 mt-0.5 ${i.due < vnToday() ? 'text-rose-400' : 'text-gray-300'}`} />}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-x-2">
                        <span className="font-medium">{i.task.title}</span>
                        <span className="text-xs text-gray-500">{freq(i.task)}{i.task.frequency !== 'daily' ? ` · ${t('due')} ${i.due.slice(5)}` : ''}</span>
                        {s && <span className={`text-[11px] px-2 py-0.5 rounded-full ${s.status === 'approved' ? 'bg-emerald-100 text-emerald-700' : s.status === 'rejected' ? 'bg-rose-100 text-rose-700' : 'bg-sky-100 text-sky-700'}`}>{t(`st_${s.status}`)}</span>}
                      </div>
                      {s ? (
                        <>
                          <div className="text-xs text-gray-500">{s.employee_name} · {new Date(s.created_at).toLocaleString()}</div>
                          {s.note && <p className="text-sm whitespace-pre-wrap">{s.note}</p>}
                          {s.review_note && <p className="text-xs text-rose-600">{t('reviewNote')}: {s.review_note}</p>}
                          {s.photo_urls.length > 0 && (
                            <div className="flex flex-wrap gap-2">
                              {s.photo_urls.filter(Boolean).map(u => (
                                <button key={u} onClick={() => setPhoto(u)}><img src={u} alt="" className="h-20 w-20 object-cover rounded-md border" /></button>
                              ))}
                            </div>
                          )}
                          <div className="flex gap-2">
                            {s.status !== 'approved' && <Button size="sm" variant="outline" onClick={() => review(s.id, 'approved')}>{t('approve')}</Button>}
                            {s.status !== 'rejected' && <Button size="sm" variant="outline" className="text-rose-600" onClick={() => review(s.id, 'rejected')}>{t('reject')}</Button>}
                            {s.status !== 'submitted' && <Button size="sm" variant="ghost" onClick={() => review(s.id, 'submitted')}>{t('resetReview')}</Button>}
                          </div>
                        </>
                      ) : <div className="text-xs text-gray-400">{t('notDone')}</div>}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
      {photo && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4" onClick={() => setPhoto(null)}>
          <img src={photo} alt="" className="max-h-full max-w-full rounded-lg" />
          <button className="absolute top-4 right-4 text-white"><X className="h-6 w-6" /></button>
        </div>
      )}
    </Card>
  )
}

function Setup({ store }: { store: string }) {
  const { t, wd, freq } = useLabels()
  const [tasks, setTasks] = useState<WorkTask[] | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const load = useCallback(async () => {
    const r = await fetch(`/api/shift/tasks?store=${encodeURIComponent(store)}`)
    setTasks(r.ok ? (await r.json()).tasks ?? [] : [])
  }, [store])
  useEffect(() => { load() }, [load])

  async function save() {
    if (!draft?.title.trim()) { setErr(t('titleRequired')); return }
    setBusy(true); setErr('')
    const r = await fetch('/api/shift/tasks', {
      method: draft.id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...draft, store }),
    })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    if (!r.ok) { setErr(d.error ?? t('failed')); return }
    setDraft(null); load()
  }

  async function remove(task: WorkTask) {
    if (!confirm(t('confirmDelete', { title: task.title }))) return
    const r = await fetch('/api/shift/tasks', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: task.id }) })
    if (!r.ok) { alert(t('failed')); return }
    load()
  }

  const edit = (task: WorkTask) => setDraft({
    id: task.id, title: task.title, description: task.description, frequency: task.frequency,
    weekday: task.weekday ?? 1, month_day: task.month_day ?? 31, require_photo: task.require_photo,
    min_photos: Math.max(1, task.min_photos), sort: task.sort, active: task.active,
  })

  return (
    <Card className="p-4 space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-gray-500">{t('setupHint')}</p>
        {!draft && <Button size="sm" className="gap-1" onClick={() => setDraft({ ...EMPTY, sort: (tasks?.length ?? 0) * 10 })}><Plus className="h-4 w-4" />{t('add')}</Button>}
      </div>

      {draft && (
        <div className="rounded-lg border p-3 space-y-3 bg-gray-50 dark:bg-gray-900/40">
          <label className="block space-y-1">
            <span className="text-xs text-gray-500">{t('title')}</span>
            <input value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} className={`${inputCls} w-full`} placeholder={t('titlePh')} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-gray-500">{t('description')}</span>
            <textarea value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} rows={2} className="w-full px-2 py-1.5 rounded-md border text-sm bg-white dark:bg-gray-900" />
          </label>
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1">
              <span className="block text-xs text-gray-500">{t('frequency')}</span>
              <select value={draft.frequency} onChange={e => setDraft({ ...draft, frequency: e.target.value as Frequency })} className={inputCls}>
                <option value="daily">{t('freqDaily')}</option>
                <option value="weekly">{t('freqWeekly')}</option>
                <option value="monthly">{t('freqMonthly')}</option>
              </select>
            </label>
            {draft.frequency === 'weekly' && (
              <label className="space-y-1">
                <span className="block text-xs text-gray-500">{t('dueWeekday')}</span>
                <select value={draft.weekday} onChange={e => setDraft({ ...draft, weekday: Number(e.target.value) })} className={inputCls}>
                  {[1, 2, 3, 4, 5, 6, 0].map(d => <option key={d} value={d}>{wd[d]}</option>)}
                </select>
              </label>
            )}
            {draft.frequency === 'monthly' && (
              <label className="space-y-1">
                <span className="block text-xs text-gray-500">{t('dueMonthDay')}</span>
                <select value={draft.month_day} onChange={e => setDraft({ ...draft, month_day: Number(e.target.value) })} className={inputCls}>
                  {Array.from({ length: 28 }, (_, i) => i + 1).map(d => <option key={d} value={d}>{d}</option>)}
                  <option value={31}>{t('monthEnd')}</option>
                </select>
              </label>
            )}
            <label className="flex items-center gap-1.5 text-sm h-9">
              <input type="checkbox" checked={draft.require_photo} onChange={e => setDraft({ ...draft, require_photo: e.target.checked })} />{t('requirePhoto')}
            </label>
            {draft.require_photo && (
              <label className="space-y-1">
                <span className="block text-xs text-gray-500">{t('minPhotos')}</span>
                <select value={draft.min_photos} onChange={e => setDraft({ ...draft, min_photos: Number(e.target.value) })} className={inputCls}>
                  {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
            )}
            <label className="space-y-1">
              <span className="block text-xs text-gray-500">{t('sort')}</span>
              <input type="number" value={draft.sort} onChange={e => setDraft({ ...draft, sort: Number(e.target.value) })} className={`${inputCls} w-20`} />
            </label>
            <label className="flex items-center gap-1.5 text-sm h-9">
              <input type="checkbox" checked={draft.active} onChange={e => setDraft({ ...draft, active: e.target.checked })} />{t('active')}
            </label>
          </div>
          {err && <p className="text-sm text-rose-600">{err}</p>}
          <div className="flex gap-2">
            <Button size="sm" onClick={save} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin mr-1" />}{t('save')}</Button>
            <Button size="sm" variant="ghost" onClick={() => { setDraft(null); setErr('') }}>{t('cancel')}</Button>
          </div>
        </div>
      )}

      {!tasks ? <Loader2 className="h-5 w-5 animate-spin text-gray-400" />
        : tasks.length === 0 ? <p className="text-sm text-gray-500 py-6 text-center">{t('noTasks')}</p>
          : (
            <div className="divide-y">
              {tasks.map(task => (
                <div key={task.id} className={`py-2.5 flex items-center gap-3 ${task.active ? '' : 'opacity-50'}`}>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{task.title}{!task.active && <span className="ml-2 text-xs text-gray-500">({t('inactive')})</span>}</div>
                    <div className="text-xs text-gray-500">{freq(task)}{task.require_photo ? ` · 📷 ≥${task.min_photos}` : ''}</div>
                  </div>
                  <button onClick={() => edit(task)} className="p-1.5 text-gray-500 hover:text-gray-800"><Pencil className="h-4 w-4" /></button>
                  <button onClick={() => remove(task)} className="p-1.5 text-gray-400 hover:text-rose-600"><Trash2 className="h-4 w-4" /></button>
                </div>
              ))}
            </div>
          )}
    </Card>
  )
}
