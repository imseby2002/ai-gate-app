'use client'

// 工作回報管理：設定員工固定工作（每日／每週／每月；全體／指定門市／指定員工），查看完成狀況與照片並審核。
// 傳入 store＝門市排班頁（只管該門市的工作）；不傳＝人事頁（全部）
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Loader2, Upload, Plus, Pencil, Trash2, CheckCircle2, Circle, ChevronLeft, ChevronRight, X, Bell, BellOff, Send, BarChart3, AlertTriangle, Target } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { addDays } from '@/lib/shift/time'
import { parseTaskLine, type Frequency, type Scope, type TaskEmployee, type WorkTask } from '@/lib/shift/work-tasks'

interface Submission {
  id: string; employee_id: string; employee_name: string; note: string; status: 'submitted' | 'approved' | 'rejected'
  review_note: string; created_at: string; photo_urls: string[]
}
interface ReportItem { task: WorkTask; period_start: string; due: string; assignees: (TaskEmployee & { channels: string[] })[]; submissions: Submission[] }

const vnToday = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
const inputCls = 'h-9 px-2 rounded-md border text-sm bg-white dark:bg-gray-900'
const EMPTY = {
  scope: 'all' as Scope, store: '', employee_ids: [] as string[], shared: false,
  title: '', description: '', frequency: 'daily' as Frequency, every: 1, times: 1, weekday: 1, month_day: 31, require_photo: true, min_photos: 1, sort: 0, active: true,
}
type Draft = typeof EMPTY & { id?: string }
const STATUS_CLS = { approved: 'bg-emerald-100 text-emerald-700', rejected: 'bg-rose-100 text-rose-700', submitted: 'bg-sky-100 text-sky-700' }

export function WorkTasksAdmin({ store }: { store?: string }) {
  const t = useTranslations('WorkTasks')
  const [view, setView] = useState<'report' | 'stats' | 'setup'>('report')
  return (
    <div className="space-y-3">
      <div className="flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-900 p-1 w-fit">
        {(['report', 'stats', 'setup'] as const).map(v => (
          <button key={v} onClick={() => setView(v)} className={`px-3 py-1.5 rounded-md text-sm ${view === v ? 'bg-white dark:bg-gray-800 shadow-sm font-medium' : 'text-gray-500'}`}>
            {v === 'report' ? t('viewReport') : v === 'stats' ? t('viewStats') : t('viewSetup')}
          </button>
        ))}
      </div>
      {view === 'report' ? <Reports store={store} /> : view === 'stats' ? <Stats store={store} /> : <Setup store={store} />}
    </div>
  )
}

function useLabels() {
  const t = useTranslations('WorkTasks')
  const wd = [t('wd0'), t('wd1'), t('wd2'), t('wd3'), t('wd4'), t('wd5'), t('wd6')]
  const freq = (task: Pick<WorkTask, 'frequency' | 'weekday' | 'month_day' | 'every' | 'times'>) => {
    const n = Math.max(1, task.every ?? 1), k = Math.max(1, task.times ?? 1)
    if (task.frequency === 'adhoc') return t('freqAdhoc')
    const base = task.frequency === 'weekly'
      ? (n > 1 ? t('freqEveryWeeks', { n }) + ' · ' : '') + t('freqWeeklyOn', { day: wd[task.weekday ?? 0] })
      : task.frequency === 'monthly'
        ? (n === 12 ? t('freqYearly') + ' · ' : n > 1 ? t('freqEveryMonths', { n }) + ' · ' : '') + (task.month_day && task.month_day < 29 ? t('freqMonthlyOn', { day: task.month_day }) : t('freqMonthlyEnd'))
        : t('freqDaily')
    return k > 1 ? `${base} · ${t('timesPer', { n: k })}` : base
  }
  const scope = (task: Pick<WorkTask, 'scope' | 'store' | 'employee_ids'>) =>
    task.scope === 'store' ? t('scopeStoreOf', { store: task.store ?? '' })
      : task.scope === 'employees' ? t('scopeEmployeesOf', { n: task.employee_ids.length })
        : t('scopeAll')
  return { t, wd, freq, scope }
}

function Reports({ store }: { store?: string }) {
  const { t, freq, scope } = useLabels()
  const [date, setDate] = useState(vnToday())
  const [items, setItems] = useState<ReportItem[] | null>(null)
  const [open, setOpen] = useState<Submission | null>(null)
  const load = useCallback(async () => {
    const q = new URLSearchParams({ date })
    if (store) q.set('store', store)
    const r = await fetch(`/api/work-tasks/reports?${q}`)
    const d = r.ok ? await r.json() : { items: [] }
    setItems(d.items ?? [])
  }, [store, date])
  useEffect(() => { load() }, [load])

  async function review(s: Submission, status: 'approved' | 'rejected' | 'submitted') {
    let review_note = ''
    if (status === 'rejected') {
      const n = prompt(t('rejectReason'))
      if (n === null) return
      review_note = n
    }
    const r = await fetch('/api/work-tasks/reports', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: s.id, status, review_note }) })
    if (!r.ok) { alert((await r.json().catch(() => ({}))).error ?? t('failed')); return }
    setOpen(null); load()
  }

  const valid = (i: ReportItem) => i.submissions.filter(s => s.status !== 'rejected')
  const need = (i: ReportItem) => Math.max(1, i.task.times ?? 1)
  const isDone = (i: ReportItem) => i.task.shared ? valid(i).length >= need(i) : i.assignees.length > 0 && i.assignees.every(a => valid(i).filter(s => s.employee_id === a.id).length >= need(i))
  const done = items?.filter(isDone).length ?? 0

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
                const ok = isDone(i)
                const v = valid(i)
                return (
                  <div key={i.task.id} className="py-3 flex gap-3">
                    {ok ? <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5" /> : <Circle className={`h-5 w-5 shrink-0 mt-0.5 ${i.due < vnToday() ? 'text-rose-400' : 'text-gray-300'}`} />}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-x-2">
                        <span className="font-medium">{i.task.title}</span>
                        <span className="text-xs text-gray-500">
                          {freq(i.task)}{i.task.frequency !== 'daily' && i.task.frequency !== 'adhoc' ? ` · ${t('due')} ${i.due.slice(5)}` : ''} · {scope(i.task)}{i.task.shared ? ` · ${t('sharedShort')}` : ''}
                        </span>
                        {!i.task.shared && <span className="text-xs font-semibold">{v.length}/{i.assignees.length}</span>}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {i.submissions.map(s => (
                          <button key={s.id} onClick={() => setOpen(s)} className={`text-xs px-2 py-1 rounded-full ${STATUS_CLS[s.status]}`}>
                            {s.employee_name} · {t(`st_${s.status}`)}{s.photo_urls.length ? ` · 📷${s.photo_urls.length}` : ''}
                          </button>
                        ))}
                        {!(i.task.shared && v.length) && i.assignees.filter(a => !i.submissions.some(s => s.employee_id === a.id)).map(a => (
                          <span key={a.id} title={a.channels.length ? a.channels.join(', ') : t('notBound')} className="text-xs px-2 py-1 rounded-full bg-gray-100 text-gray-500 inline-flex items-center gap-1">
                            {a.channels.length ? <Bell className="h-3 w-3 text-indigo-500" /> : <BellOff className="h-3 w-3 text-gray-300" />}{a.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
      {open && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setOpen(null)}>
          <div className="bg-white dark:bg-gray-900 rounded-xl max-w-2xl w-full max-h-full overflow-auto p-4 space-y-3" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2">
              <span className="font-semibold">{open.employee_name}</span>
              <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATUS_CLS[open.status]}`}>{t(`st_${open.status}`)}</span>
              <span className="text-xs text-gray-500">{new Date(open.created_at).toLocaleString()}</span>
              <button onClick={() => setOpen(null)} className="ml-auto p-1 text-gray-500"><X className="h-5 w-5" /></button>
            </div>
            {open.note && <p className="text-sm whitespace-pre-wrap">{open.note}</p>}
            {open.review_note && <p className="text-xs text-rose-600">{t('reviewNote')}: {open.review_note}</p>}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {open.photo_urls.filter(Boolean).map(u => (
                <a key={u} href={u} target="_blank" rel="noreferrer"><img src={u} alt="" className="w-full aspect-square object-cover rounded-md border" /></a>
              ))}
            </div>
            <div className="flex gap-2">
              {open.status !== 'approved' && <Button size="sm" onClick={() => review(open, 'approved')}>{t('approve')}</Button>}
              {open.status !== 'rejected' && <Button size="sm" variant="outline" className="text-rose-600" onClick={() => review(open, 'rejected')}>{t('reject')}</Button>}
              {open.status !== 'submitted' && <Button size="sm" variant="ghost" onClick={() => review(open, 'submitted')}>{t('resetReview')}</Button>}
            </div>
          </div>
        </div>
      )}
    </Card>
  )
}

function Setup({ store }: { store?: string }) {
  const { t, wd, freq, scope } = useLabels()
  const [data, setData] = useState<{ tasks: WorkTask[]; employees: TaskEmployee[]; stores: string[]; full: boolean } | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [importing, setImporting] = useState(false)
  const [search, setSearch] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const load = useCallback(async () => {
    const r = await fetch(`/api/work-tasks${store ? `?store=${encodeURIComponent(store)}` : ''}`)
    setData(r.ok ? await r.json() : { tasks: [], employees: [], stores: [], full: false })
  }, [store])
  useEffect(() => { load() }, [load])

  const employees = useMemo(() => (data?.employees ?? []).filter(e => !store || e.store === store), [data, store])
  const filtered = employees.filter(e => !search || `${e.name} ${e.store}`.toLowerCase().includes(search.toLowerCase()))
  // 門市頁或無人事權限：只能建「指定門市」
  const storeOnly = !!store || data?.full === false

  async function save() {
    if (!draft) return
    if (!draft.title.trim()) { setErr(t('titleRequired')); return }
    if (draft.scope === 'store' && !draft.store) { setErr(t('storeRequired')); return }
    if (draft.scope === 'employees' && !draft.employee_ids.length) { setErr(t('employeesRequired')); return }
    setBusy(true); setErr('')
    const r = await fetch('/api/work-tasks', { method: draft.id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    if (!r.ok) { setErr(d.error ?? t('failed')); return }
    setDraft(null); load()
  }

  async function remove(task: WorkTask) {
    if (!confirm(t('confirmDelete', { title: task.title }))) return
    const r = await fetch('/api/work-tasks', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: task.id }) })
    if (!r.ok) { alert(t('failed')); return }
    load()
  }

  const newDraft = (): Draft => ({
    ...EMPTY, sort: (data?.tasks.length ?? 0) * 10,
    ...(storeOnly ? { scope: 'store' as Scope, store: store ?? data?.stores[0] ?? '' } : {}),
  })
  const edit = (task: WorkTask) => setDraft({
    id: task.id, scope: task.scope, store: task.store ?? '', employee_ids: task.employee_ids ?? [], shared: task.shared,
    title: task.title, description: task.description, frequency: task.frequency, every: task.every ?? 1, times: task.times ?? 1,
    weekday: task.weekday ?? 1, month_day: task.month_day ?? 31, require_photo: task.require_photo,
    min_photos: Math.max(1, task.min_photos), sort: task.sort, active: task.active,
  })
  const toggleEmp = (id: string) => draft && setDraft({
    ...draft, employee_ids: draft.employee_ids.includes(id) ? draft.employee_ids.filter(x => x !== id) : [...draft.employee_ids, id],
  })

  return (
    <>
    {!store && <RemindSettings />}
    <Card className="p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-gray-500">{t('setupHint')}</p>
        {!draft && data && (
          <div className="flex gap-2 shrink-0">
            <Button size="sm" variant="outline" className="gap-1" onClick={() => setImporting(v => !v)}><Upload className="h-4 w-4" />{t('import')}</Button>
            <Button size="sm" className="gap-1" onClick={() => setDraft(newDraft())}><Plus className="h-4 w-4" />{t('add')}</Button>
          </div>
        )}
      </div>
      {importing && data && !draft && (
        <ImportTasks base={newDraft()} stores={data.stores} storeLocked={!!store} storeOnly={storeOnly} freq={freq}
          onDone={() => { setImporting(false); load() }} />
      )}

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
              <span className="block text-xs text-gray-500">{t('scope')}</span>
              <select value={draft.scope} disabled={storeOnly} onChange={e => setDraft({ ...draft, scope: e.target.value as Scope })} className={inputCls}>
                <option value="all">{t('scopeAll')}</option>
                <option value="store">{t('scopeStore')}</option>
                <option value="employees">{t('scopeEmployees')}</option>
              </select>
            </label>
            {draft.scope === 'store' && (
              <label className="space-y-1">
                <span className="block text-xs text-gray-500">{t('store')}</span>
                <select value={draft.store} disabled={!!store} onChange={e => setDraft({ ...draft, store: e.target.value })} className={inputCls}>
                  <option value="">—</option>
                  {[...new Set([...(data?.stores ?? []), ...(draft.store ? [draft.store] : [])])].map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
            )}
            <label className="flex items-center gap-1.5 text-sm h-9">
              <input type="checkbox" checked={draft.shared} onChange={e => setDraft({ ...draft, shared: e.target.checked })} />{t('shared')}
            </label>
          </div>
          {draft.scope === 'employees' && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="text-xs text-gray-500">{t('pickEmployees', { n: draft.employee_ids.length })}</span>
                <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('search')} className={`${inputCls} h-8 ml-auto w-40`} />
              </div>
              <div className="max-h-48 overflow-auto rounded-md border bg-white dark:bg-gray-900 p-2 grid grid-cols-2 sm:grid-cols-3 gap-1">
                {filtered.map(e => (
                  <label key={e.id} className="flex items-center gap-1.5 text-sm truncate">
                    <input type="checkbox" checked={draft.employee_ids.includes(e.id)} onChange={() => toggleEmp(e.id)} />
                    <span className="truncate">{e.name}{e.store && <span className="text-xs text-gray-400"> · {e.store}</span>}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1">
              <span className="block text-xs text-gray-500">{t('frequency')}</span>
              <select value={draft.frequency} onChange={e => setDraft({ ...draft, frequency: e.target.value as Frequency })} className={inputCls}>
                <option value="daily">{t('freqDaily')}</option>
                <option value="weekly">{t('freqWeekly')}</option>
                <option value="monthly">{t('freqMonthly')}</option>
                <option value="adhoc">{t('freqAdhoc')}</option>
              </select>
            </label>
            {(draft.frequency === 'weekly' || draft.frequency === 'monthly') && (
              <label className="space-y-1">
                <span className="block text-xs text-gray-500">{t('every')}</span>
                <select value={draft.every} onChange={e => setDraft({ ...draft, every: Number(e.target.value) })} className={inputCls}>
                  {(draft.frequency === 'weekly' ? [1, 2, 3, 4] : [1, 2, 3, 4, 6, 12]).map(n => (
                    <option key={n} value={n}>{draft.frequency === 'weekly' ? (n === 1 ? t('freqWeekly') : t('freqEveryWeeks', { n })) : n === 1 ? t('freqMonthly') : n === 12 ? t('freqYearly') : t('freqEveryMonths', { n })}</option>
                  ))}
                </select>
              </label>
            )}
            {draft.frequency !== 'adhoc' && (
              <label className="space-y-1">
                <span className="block text-xs text-gray-500">{t('timesLabel')}</span>
                <input type="number" min={1} max={31} value={draft.times} onChange={e => setDraft({ ...draft, times: Math.max(1, Math.min(31, Number(e.target.value) || 1)) })} className={`${inputCls} w-20`} />
              </label>
            )}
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

      {!data ? <Loader2 className="h-5 w-5 animate-spin text-gray-400" />
        : data.tasks.length === 0 ? <p className="text-sm text-gray-500 py-6 text-center">{t('noTasks')}</p>
          : (
            <div className="divide-y">
              {data.tasks.map(task => (
                <div key={task.id} className={`py-2.5 flex items-center gap-3 ${task.active ? '' : 'opacity-50'}`}>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{task.title}{!task.active && <span className="ml-2 text-xs text-gray-500">({t('inactive')})</span>}</div>
                    <div className="text-xs text-gray-500">
                      {freq(task)} · {scope(task)}{task.shared ? ` · ${t('sharedShort')}` : ''}{task.require_photo ? ` · 📷 ≥${task.min_photos}` : ''}
                    </div>
                  </div>
                  <button onClick={() => edit(task)} className="p-1.5 text-gray-500 hover:text-gray-800"><Pencil className="h-4 w-4" /></button>
                  <button onClick={() => remove(task)} className="p-1.5 text-gray-400 hover:text-rose-600"><Trash2 className="h-4 w-4" /></button>
                </div>
              ))}
            </div>
          )}
    </Card>
    </>
  )
}

const CH_LABEL: Record<string, string> = { line: 'LINE', zalo: 'Zalo', telegram: 'Telegram', whatsapp: 'WhatsApp' }

// 批次匯入：一行一項，例「擦拭鋁框與玻璃(3次/周)」「洗保潔墊(1次/2月或髒汙)」「拖鞋清洗 不定時」
function ImportTasks({ base, stores, storeLocked, storeOnly, freq, onDone }: {
  base: Draft; stores: string[]; storeLocked: boolean; storeOnly: boolean
  freq: (t: Pick<WorkTask, 'frequency' | 'weekday' | 'month_day' | 'every' | 'times'>) => string
  onDone: () => void
}) {
  const t = useTranslations('WorkTasks')
  const [text, setText] = useState('')
  const [scope, setScope] = useState<Scope>(base.scope === 'employees' ? 'all' : base.scope)
  const [store, setStore] = useState(base.store || stores[0] || '')
  const [shared, setShared] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const rows = useMemo(() => text.split('\n').map(parseTaskLine).filter((x): x is NonNullable<typeof x> => !!x), [text])
  async function run() {
    if (!rows.length) return
    if (scope === 'store' && !store) { setErr(t('storeRequired')); return }
    setBusy(true); setErr('')
    const tasks = rows.map((x, i) => ({
      ...EMPTY, ...x, scope, store: scope === 'store' ? store : '', shared, sort: base.sort + i * 10,
      weekday: 0, month_day: 31,
    }))
    const r = await fetch('/api/work-tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tasks }) })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    if (!r.ok) { setErr(d.error ?? t('failed')); return }
    alert(t('importDone', { n: d.inserted ?? 0 }))
    onDone()
  }
  return (
    <div className="rounded-lg border p-3 space-y-3 bg-gray-50 dark:bg-gray-900/40">
      <p className="text-xs text-gray-500">{t('importHint')}</p>
      <textarea value={text} onChange={e => setText(e.target.value)} rows={8} placeholder={'擦拭鋁框與玻璃(3次/周)\n冷氣機濾網清潔(2次/月)\n洗保潔墊(1次/2月或髒汙)\n洗冷氣機(1次/年)\n拖鞋清洗 不定時'}
        className="w-full px-2 py-1.5 rounded-md border text-sm bg-white dark:bg-gray-900 font-mono" />
      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1">
          <span className="block text-xs text-gray-500">{t('scope')}</span>
          <select value={scope} disabled={storeOnly} onChange={e => setScope(e.target.value as Scope)} className={inputCls}>
            <option value="all">{t('scopeAll')}</option>
            <option value="store">{t('scopeStore')}</option>
          </select>
        </label>
        {scope === 'store' && (
          <label className="space-y-1">
            <span className="block text-xs text-gray-500">{t('store')}</span>
            <select value={store} disabled={storeLocked} onChange={e => setStore(e.target.value)} className={inputCls}>
              <option value="">—</option>
              {stores.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
        )}
        <label className="flex items-center gap-1.5 text-sm h-9">
          <input type="checkbox" checked={shared} onChange={e => setShared(e.target.checked)} />{t('shared')}
        </label>
      </div>
      {rows.length > 0 && (
        <div className="max-h-64 overflow-auto rounded-md border bg-white dark:bg-gray-900 divide-y text-sm">
          {rows.map((x, i) => (
            <div key={i} className="px-2 py-1.5 flex gap-3">
              <span className="flex-1 truncate">{x.title}{x.description && <span className="text-xs text-gray-400"> · {x.description}</span>}</span>
              <span className={`text-xs shrink-0 ${x.frequency === 'adhoc' ? 'text-amber-600' : 'text-gray-500'}`}>{freq({ ...x, weekday: 0, month_day: 31 })}</span>
            </div>
          ))}
        </div>
      )}
      {err && <p className="text-sm text-rose-600">{err}</p>}
      <Button size="sm" onClick={run} disabled={busy || !rows.length}>{busy && <Loader2 className="h-4 w-4 animate-spin mr-1" />}{t('importRun', { n: rows.length })}</Button>
    </div>
  )
}

// 未完成提醒設定：提醒時段（越南時間整點）、啟用、立即提醒
// 主管通知群組（選用）：產生 GR 綁定碼 → 把公司官方帳號加入 LINE／Telegram 群組 → 在群組傳碼
function NotifyGroups() {
  const t = useTranslations('WorkTasks')
  const [d, setD] = useState<{ groups: { id: string; store: string | null; channel: string; display_name: string }[]; stores: string[]; accounts: { channel: string; label: string; name: string }[]; can_edit: boolean } | null>(null)
  const [store, setStore] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => fetch('/api/work-tasks/groups').then(r => r.ok ? r.json() : null).then(setD).catch(() => {}), [])
  useEffect(() => { void load() }, [load])
  if (!d) return null
  async function newCode() {
    setBusy(true)
    const r = await fetch('/api/work-tasks/groups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ store }) })
    const x = await r.json().catch(() => ({}))
    setBusy(false)
    if (r.ok) setCode(x.code)
  }
  async function remove(id: string) {
    if (!confirm(t('groupRemoveConfirm'))) return
    await fetch('/api/work-tasks/groups', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
    load()
  }
  return (
    <div className="rounded-lg border bg-gray-50 dark:bg-gray-900/40 p-3 space-y-2">
      <p className="text-xs text-gray-500">{t('groupsHint')}</p>
      {d.groups.length === 0 ? <p className="text-sm text-gray-400">{t('groupNone')}</p> : (
        <div className="flex flex-wrap gap-2">
          {d.groups.map(g => (
            <span key={g.id} className="text-xs px-2 py-1 rounded-full bg-emerald-100 text-emerald-700 inline-flex items-center gap-1">
              {CH_LABEL[g.channel] ?? g.channel}{g.display_name ? ` · ${g.display_name}` : ''} · {g.store || t('groupAllStores')}
              {d.can_edit && <button onClick={() => remove(g.id)} className="ml-0.5 hover:text-rose-600" aria-label={t('groupRemove')}><X className="h-3 w-3" /></button>}
            </span>
          ))}
        </div>
      )}
      {d.can_edit && (
        <div className="flex flex-wrap items-center gap-2">
          <select value={store} onChange={e => { setStore(e.target.value); setCode('') }} className={inputCls}>
            <option value="">{t('groupAllStores')}</option>
            {d.stores.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <Button size="sm" variant="outline" disabled={busy} onClick={newCode}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}{t('groupNewCode')}</Button>
          <Button size="sm" variant="ghost" onClick={() => { setCode(''); load() }}>{t('groupRefresh')}</Button>
        </div>
      )}
      {code && (
        <div className="text-sm space-y-1">
          <div>{t('groupCodeHint', { accounts: d.accounts.map(a => `${a.label}${a.name ? ` ${a.name}` : ''}`).join('、') || '—' })}</div>
          <div className="font-mono text-lg font-bold text-indigo-700">{code}</div>
          <div className="text-xs text-gray-500">{t('groupCodeTelegram', { code })}</div>
        </div>
      )}
    </div>
  )
}

function RemindSettings() {
  const t = useTranslations('WorkTasks')
  const [st, setSt] = useState<{ remind_enabled: boolean; remind_hours: number[]; remind_managers: boolean; remind_groups: boolean; report_enabled: boolean; report_hour: number; overdue_enabled: boolean; overdue_hour: number; weekly_enabled: boolean; weekly_weekday: number; weekly_hour: number; monthly_enabled: boolean; monthly_day: number; monthly_hour: number; channels: string[]; bound_employees: number; can_edit: boolean } | null>(null)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    fetch('/api/work-tasks/settings').then(r => r.ok ? r.json() : null).then(setSt).catch(() => {})
  }, [])
  if (!st) return null

  async function save(patch: Partial<{ remind_enabled: boolean; remind_hours: number[]; remind_managers: boolean; remind_groups: boolean; report_enabled: boolean; report_hour: number; overdue_enabled: boolean; overdue_hour: number; weekly_enabled: boolean; weekly_weekday: number; weekly_hour: number; monthly_enabled: boolean; monthly_day: number; monthly_hour: number }>) {
    if (!st) return
    const next = { remind_enabled: st.remind_enabled, remind_hours: st.remind_hours, remind_managers: st.remind_managers, remind_groups: st.remind_groups, report_enabled: st.report_enabled, report_hour: st.report_hour, overdue_enabled: st.overdue_enabled, overdue_hour: st.overdue_hour, weekly_enabled: st.weekly_enabled, weekly_weekday: st.weekly_weekday, weekly_hour: st.weekly_hour, monthly_enabled: st.monthly_enabled, monthly_day: st.monthly_day, monthly_hour: st.monthly_hour, ...patch }
    setSt(s => s && { ...s, ...next }); setMsg('')
    const r = await fetch('/api/work-tasks/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(next) })
    setMsg(r.ok ? t('saved') : t('failed'))
  }
  async function remindNow() {
    if (!confirm(t('remindNowConfirm'))) return
    setBusy(true); setMsg('')
    const r = await fetch('/api/work-tasks/settings', { method: 'POST' })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    setMsg(r.ok ? t('remindNowDone', { employees: d.employees ?? 0, sent: d.sent ?? 0 }) : (d.error ?? t('failed')))
  }
  async function reportNow() {
    setBusy(true); setMsg('')
    const r = await fetch('/api/work-tasks/settings?report=1', { method: 'POST' })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    setMsg(r.ok ? (d.reports ? t('reportNowDone') : t('reportNowEmpty')) : (d.error ?? t('failed')))
  }
  async function monthlyNow() {
    setBusy(true); setMsg('')
    const r = await fetch('/api/work-tasks/settings?monthly=1', { method: 'POST' })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    setMsg(r.ok ? (d.reports ? t('monthlyNowDone') : t('monthlyNowEmpty')) : (d.error ?? t('failed')))
  }
  async function weeklyNow() {
    setBusy(true); setMsg('')
    const r = await fetch('/api/work-tasks/settings?weekly=1', { method: 'POST' })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    setMsg(r.ok ? (d.reports ? t('weeklyNowDone') : t('weeklyNowEmpty')) : (d.error ?? t('failed')))
  }
  async function overdueNow() {
    setBusy(true); setMsg('')
    const r = await fetch('/api/work-tasks/settings?overdue=1', { method: 'POST' })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    setMsg(r.ok ? (d.items ? t('overdueNowDone', { items: d.items, managers: d.managers ?? 0 }) : t('overdueNowEmpty')) : (d.error ?? t('failed')))
  }
  const toggleHour = (h: number) => save({
    remind_hours: st.remind_hours.includes(h) ? st.remind_hours.filter(x => x !== h) : [...st.remind_hours, h].sort((a, b) => a - b),
  })

  return (
    <Card className="p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Bell className="h-4 w-4 text-indigo-600" /><span className="font-semibold">{t('remindTitle')}</span>
        <label className="flex items-center gap-1.5 text-sm ml-2">
          <input type="checkbox" disabled={!st.can_edit} checked={st.remind_enabled} onChange={e => save({ remind_enabled: e.target.checked })} />{t('remindEnabled')}
        </label>
        {st.can_edit && <Button size="sm" variant="outline" className="ml-auto gap-1" disabled={busy} onClick={remindNow}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}{t('remindNow')}
        </Button>}
      </div>
      <p className="text-xs text-gray-500">{t('remindHint')}</p>
      <div className="text-sm">
        {t('remindChannels')}：{st.channels.length ? st.channels.map(c => CH_LABEL[c] ?? c).join('、') : <span className="text-amber-600">{t('remindNoChannel')}</span>}
        <span className="text-gray-500"> · {t('remindBound', { n: st.bound_employees })}</span>
      </div>
      {st.remind_enabled && (
        <div className="space-y-1">
          <span className="text-xs text-gray-500">{t('remindHours')}</span>
          <div className="flex flex-wrap gap-1">
            {Array.from({ length: 18 }, (_, i) => i + 6).map(h => (
              <button key={h} disabled={!st.can_edit} onClick={() => toggleHour(h)}
                className={`h-8 w-12 rounded-md border text-xs ${st.remind_hours.includes(h) ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white dark:bg-gray-900 text-gray-600'}`}>
                {String(h).padStart(2, '0')}:00
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-4 pt-1">
            <label className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" disabled={!st.can_edit} checked={st.remind_managers} onChange={e => save({ remind_managers: e.target.checked })} />{t('remindManagers')}
            </label>
            <label className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" disabled={!st.can_edit} checked={st.remind_groups} onChange={e => save({ remind_groups: e.target.checked })} />{t('remindGroups')}
            </label>
          </div>
          {st.remind_groups && <NotifyGroups />}
        </div>
      )}
      <div className="border-t pt-3 flex flex-wrap items-center gap-2">
        <BarChart3 className="h-4 w-4 text-indigo-600" /><span className="font-semibold">{t('reportTitle')}</span>
        <label className="flex items-center gap-1.5 text-sm ml-2">
          <input type="checkbox" disabled={!st.can_edit} checked={st.report_enabled} onChange={e => save({ report_enabled: e.target.checked })} />{t('remindEnabled')}
        </label>
        {st.report_enabled && (
          <select disabled={!st.can_edit} value={st.report_hour} onChange={e => save({ report_hour: Number(e.target.value) })} className={inputCls}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
          </select>
        )}
        {st.can_edit && <Button size="sm" variant="outline" className="ml-auto gap-1" disabled={busy} onClick={reportNow}><Send className="h-4 w-4" />{t('reportNow')}</Button>}
      </div>
      <p className="text-xs text-gray-500">{t('reportHint')}</p>
      <div className="border-t pt-3 flex flex-wrap items-center gap-2">
        <AlertTriangle className="h-4 w-4 text-red-600" /><span className="font-semibold">{t('overdueTitle')}</span>
        <label className="flex items-center gap-1.5 text-sm ml-2">
          <input type="checkbox" disabled={!st.can_edit} checked={st.overdue_enabled} onChange={e => save({ overdue_enabled: e.target.checked })} />{t('remindEnabled')}
        </label>
        {st.overdue_enabled && (
          <select disabled={!st.can_edit} value={st.overdue_hour} onChange={e => save({ overdue_hour: Number(e.target.value) })} className={inputCls}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
          </select>
        )}
        {st.can_edit && <Button size="sm" variant="outline" className="ml-auto gap-1" disabled={busy} onClick={overdueNow}><Send className="h-4 w-4" />{t('overdueNow')}</Button>}
      </div>
      <p className="text-xs text-gray-500">{t('overdueHint')}</p>
      <div className="border-t pt-3 flex flex-wrap items-center gap-2">
        <Target className="h-4 w-4 text-indigo-600" /><span className="font-semibold">{t('weeklyTitle')}</span>
        <label className="flex items-center gap-1.5 text-sm ml-2">
          <input type="checkbox" disabled={!st.can_edit} checked={st.weekly_enabled} onChange={e => save({ weekly_enabled: e.target.checked })} />{t('remindEnabled')}
        </label>
        {st.weekly_enabled && <>
          <select disabled={!st.can_edit} value={st.weekly_weekday} onChange={e => save({ weekly_weekday: Number(e.target.value) })} className={inputCls}>
            {[1, 2, 3, 4, 5, 6, 0].map(d => <option key={d} value={d}>{t(`wd${d}`)}</option>)}
          </select>
          <select disabled={!st.can_edit} value={st.weekly_hour} onChange={e => save({ weekly_hour: Number(e.target.value) })} className={inputCls}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
          </select>
        </>}
        {st.can_edit && <Button size="sm" variant="outline" className="ml-auto gap-1" disabled={busy} onClick={weeklyNow}><Send className="h-4 w-4" />{t('weeklyNow')}</Button>}
      </div>
      <p className="text-xs text-gray-500">{t('weeklyHint')}</p>
      <div className="border-t pt-3 flex flex-wrap items-center gap-2">
        <Target className="h-4 w-4 text-indigo-600" /><span className="font-semibold">{t('monthlyTitle')}</span>
        <label className="flex items-center gap-1.5 text-sm ml-2">
          <input type="checkbox" disabled={!st.can_edit} checked={st.monthly_enabled} onChange={e => save({ monthly_enabled: e.target.checked })} />{t('remindEnabled')}
        </label>
        {st.monthly_enabled && <>
          <select disabled={!st.can_edit} value={st.monthly_day} onChange={e => save({ monthly_day: Number(e.target.value) })} className={inputCls}>
            {Array.from({ length: 28 }, (_, i) => i + 1).map(d => <option key={d} value={d}>{t('monthlyDay', { d })}</option>)}
          </select>
          <select disabled={!st.can_edit} value={st.monthly_hour} onChange={e => save({ monthly_hour: Number(e.target.value) })} className={inputCls}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
          </select>
        </>}
        {st.can_edit && <Button size="sm" variant="outline" className="ml-auto gap-1" disabled={busy} onClick={monthlyNow}><Send className="h-4 w-4" />{t('monthlyNow')}</Button>}
      </div>
      <p className="text-xs text-gray-500">{t('monthlyHint')}</p>
      {msg && <p className="text-sm text-gray-600">{msg}</p>}
    </Card>
  )
}


interface Tally { expected: number; done: number; late: number }
interface StatsData {
  from: string; to: string; total: Tally
  days: (Tally & { date: string })[]
  employees: (Tally & { id: string; name: string; store: string })[]
  stores: (Tally & { store: string })[]
  tasks: (Tally & { id: string; title: string })[]
  missed: { date: string; task: string; name: string }[]
  storeOptions: string[]
  goals: {
    total: Tally; open: number
    employees: (Tally & { id: string; name: string; store: string })[]
    items: { id: string; title: string; due: string; state: 'ontime' | 'late' | 'overdue' | 'pending'; names: string }[]
  }
}
const GOAL_STATE: Record<string, string> = { ontime: 'bg-emerald-100 text-emerald-700', late: 'bg-amber-100 text-amber-700', overdue: 'bg-rose-100 text-rose-700', pending: 'bg-gray-100 text-gray-600' }
const pctOf = (x: Tally) => (x.expected ? Math.round((x.done / x.expected) * 100) : null)
const barCls = (p: number | null) => p === null ? 'bg-gray-200' : p >= 90 ? 'bg-emerald-500' : p >= 70 ? 'bg-amber-400' : 'bg-rose-500'
const txtCls = (p: number | null) => p === null ? 'text-gray-400' : p >= 90 ? 'text-emerald-600' : p >= 70 ? 'text-amber-600' : 'text-rose-600'

// 主管完成率報表：區間內每日／門市／員工／工作項目的完成率與未完成明細
function Stats({ store }: { store?: string }) {
  const t = useTranslations('WorkTasks')
  const today = vnToday()
  const [range, setRange] = useState({ from: addDays(today, -6), to: today })
  const [storeF, setStoreF] = useState(store ?? '')
  const [d, setD] = useState<StatsData | null>(null)
  const load = useCallback(async () => {
    const q = new URLSearchParams(range)
    if (storeF) q.set('store', storeF)
    const r = await fetch(`/api/work-tasks/stats?${q}`)
    setD(r.ok ? await r.json() : null)
  }, [range, storeF])
  useEffect(() => { load() }, [load])

  const presets: [string, string, string][] = [
    [t('rangeToday'), today, today],
    [t('range7'), addDays(today, -6), today],
    [t('range30'), addDays(today, -29), today],
    [t('rangeMonth'), today.slice(0, 8) + '01', today],
  ]
  const Row = ({ label, sub, x }: { label: string; sub?: string; x: Tally }) => {
    const p = pctOf(x)
    return (
      <div className="flex items-center gap-3 py-1.5">
        <div className="w-36 sm:w-48 min-w-0 truncate text-sm">{label}{sub && <span className="text-xs text-gray-400"> · {sub}</span>}</div>
        <div className="flex-1 h-2.5 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden"><div className={`h-full ${barCls(p)}`} style={{ width: `${p ?? 0}%` }} /></div>
        <div className={`w-28 text-right text-sm tabular-nums ${txtCls(p)}`}>{p ?? '—'}% <span className="text-xs text-gray-400">{x.done}/{x.expected}</span></div>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <Card className="p-4 flex flex-wrap items-end gap-2">
        <div className="flex gap-1">
          {presets.map(([label, f, to]) => (
            <Button key={label} size="sm" variant={range.from === f && range.to === to ? 'default' : 'outline'} onClick={() => setRange({ from: f, to })}>{label}</Button>
          ))}
        </div>
        <input type="date" value={range.from} max={range.to} onChange={e => e.target.value && setRange(r => ({ ...r, from: e.target.value }))} className={inputCls} />
        <span className="text-gray-400 pb-2">~</span>
        <input type="date" value={range.to} max={today} onChange={e => e.target.value && setRange(r => ({ ...r, to: e.target.value }))} className={inputCls} />
        {!store && (d?.storeOptions.length ?? 0) > 1 && (
          <select value={storeF} onChange={e => setStoreF(e.target.value)} className={inputCls}>
            <option value="">{t('allStores')}</option>
            {d!.storeOptions.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        )}
      </Card>

      {!d ? <Card className="p-4"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></Card>
        : d.total.expected === 0 && !d.goals.items.length && !d.goals.open ? <Card className="p-6 text-center text-sm text-gray-500">{t('statsEmpty')}</Card>
          : (
            <>
              {d.total.expected > 0 && <>
              <div className="grid grid-cols-3 gap-3">
                <Card className="p-4"><div className="text-xs text-gray-500">{t('statRate')}</div><div className={`text-3xl font-bold ${txtCls(pctOf(d.total))}`}>{pctOf(d.total)}%</div></Card>
                <Card className="p-4"><div className="text-xs text-gray-500">{t('statDone')}</div><div className="text-3xl font-bold">{d.total.done}<span className="text-base text-gray-400">/{d.total.expected}</span></div></Card>
                <Card className="p-4"><div className="text-xs text-gray-500">{t('statLate')}</div><div className="text-3xl font-bold text-amber-600">{d.total.late}</div></Card>
              </div>
              {d.days.length > 1 && (
                <Card className="p-4"><div className="font-semibold text-sm mb-1">{t('statByDay')}</div>
                  {[...d.days].reverse().filter(x => x.expected).map(x => <Row key={x.date} label={x.date.slice(5)} x={x} />)}
                </Card>
              )}
              {d.stores.length > 1 && (
                <Card className="p-4"><div className="font-semibold text-sm mb-1">{t('statByStore')}</div>
                  {d.stores.map(x => <Row key={x.store} label={x.store} x={x} />)}
                </Card>
              )}
              <Card className="p-4"><div className="font-semibold text-sm mb-1">{t('statByEmployee')}</div>
                {[...d.employees].sort((a, b) => (pctOf(a) ?? 0) - (pctOf(b) ?? 0)).map(x => <Row key={x.id} label={x.name} sub={x.store} x={x} />)}
              </Card>
              <Card className="p-4"><div className="font-semibold text-sm mb-1">{t('statByTask')}</div>
                {[...d.tasks].sort((a, b) => (pctOf(a) ?? 0) - (pctOf(b) ?? 0)).map(x => <Row key={x.id} label={x.title} x={x} />)}
              </Card>
              {d.missed.length > 0 && (
                <Card className="p-4"><div className="font-semibold text-sm mb-2">{t('statMissed', { n: d.missed.length })}</div>
                  <div className="max-h-72 overflow-auto divide-y text-sm">
                    {d.missed.map((m, i) => (
                      <div key={i} className="py-1.5 flex gap-3"><span className="text-gray-500 w-12 shrink-0">{m.date.slice(5)}</span><span className="flex-1 min-w-0 truncate">{m.task}</span><span className="text-gray-600 truncate max-w-[40%]">{m.name}</span></div>
                    ))}
                  </div>
                </Card>
              )}
              </>}
              {(d.goals.items.length > 0 || d.goals.open > 0) && (
                <Card className="p-4 space-y-3">
                  <div className="flex items-center gap-1.5 font-semibold"><Target className="h-4 w-4 text-indigo-600" />{t('goalTitle')}</div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div><div className="text-xs text-gray-500">{t('statRate')}</div><div className={`text-2xl font-bold ${txtCls(pctOf(d.goals.total))}`}>{pctOf(d.goals.total) ?? '—'}%</div></div>
                    <div><div className="text-xs text-gray-500">{t('statDone')}</div><div className="text-2xl font-bold">{d.goals.total.done}<span className="text-sm text-gray-400">/{d.goals.total.expected}</span></div></div>
                    <div><div className="text-xs text-gray-500">{t('statLate')}</div><div className="text-2xl font-bold text-amber-600">{d.goals.total.late}</div></div>
                    <div><div className="text-xs text-gray-500">{t('goalOpen')}</div><div className="text-2xl font-bold text-indigo-600">{d.goals.open}</div></div>
                  </div>
                  {d.goals.employees.length > 0 && (
                    <div><div className="text-sm font-medium mb-1">{t('statByEmployee')}</div>
                      {[...d.goals.employees].sort((a, b) => (pctOf(a) ?? 0) - (pctOf(b) ?? 0)).map(x => <Row key={x.id} label={x.name} sub={x.store} x={x} />)}
                    </div>
                  )}
                  {d.goals.items.length > 0 && (
                    <div className="max-h-72 overflow-auto divide-y text-sm">
                      {d.goals.items.map(g => (
                        <div key={g.id} className="py-1.5 flex items-center gap-3">
                          <span className="text-gray-500 w-12 shrink-0">{g.due.slice(5)}</span>
                          <span className="flex-1 min-w-0 truncate">{g.title}</span>
                          <span className="text-gray-600 truncate max-w-[30%]">{g.names}</span>
                          <span className={`shrink-0 rounded-full px-2 text-[11px] ${GOAL_STATE[g.state]}`}>{t(`goalState_${g.state}`)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="text-xs text-gray-500">{t('goalHint')}</p>
                </Card>
              )}
            </>
          )}
    </div>
  )
}
