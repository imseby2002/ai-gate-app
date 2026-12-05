'use client'

// 員工專區「工作回報」：指派給自己的每日／每週／每月固定工作，勾選完成並拍照提交
import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, CheckCircle2, Circle, Camera, X, Undo2, AlertTriangle, Bell, Copy, ExternalLink } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { freqLabel, MAX_PHOTOS, type WorkTask } from '@/lib/shift/work-tasks'

type PortalTask = Pick<WorkTask, 'id' | 'title' | 'description' | 'frequency' | 'every' | 'times' | 'shared' | 'require_photo' | 'min_photos'>

interface Item {
  task: PortalTask
  period_start: string
  due: string
  done_count: number
  finished: boolean
  submission: null | {
    id: string; employee_name: string; note: string; status: 'submitted' | 'approved' | 'rejected'
    review_note: string; created_at: string; mine: boolean; photo_urls: string[]
  }
}

const FREQ: Record<string, string> = { daily: 'Hằng ngày / 每日', weekly: 'Hằng tuần / 每週', monthly: 'Định kỳ theo tháng / 每月或更久', adhoc: 'Không định kỳ / 不定時' }
const STATUS: Record<string, [string, string]> = {
  submitted: ['Đã nộp / 已提交', 'bg-sky-100 text-sky-700'],
  approved: ['Đã duyệt / 已核准', 'bg-emerald-100 text-emerald-700'],
  rejected: ['Bị trả lại / 已退回', 'bg-rose-100 text-rose-700'],
}
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`

// 壓縮照片：長邊 1600px、JPEG 0.8（避免上傳超過伺服器限制）
async function compress(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/')) return file
  try {
    const bmp = await createImageBitmap(file)
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height))
    const c = document.createElement('canvas')
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale)
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height)
    bmp.close()
    return await new Promise<Blob>((res) => c.toBlob(b => res(b ?? file), 'image/jpeg', 0.8))
  } catch { return file }
}

export function WorkTasksCard({ api, onCount }: { api: string; onCount?: (n: number) => void }) {
  const [data, setData] = useState<{ today: string; items: Item[] } | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const load = useCallback(async () => {
    const r = await fetch(`${api}/tasks`)
    const d = r.ok ? await r.json() : { today: '', items: [] }
    setData(d)
    onCount?.((d.items as Item[]).filter(i => !i.finished && i.task.frequency !== 'adhoc').length)
  }, [api, onCount])
  useEffect(() => { load() }, [load])

  if (!data) return <Card className="p-5"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></Card>
  if (data.items.length === 0) return <div className="space-y-4"><NotifyBindCard api={api} /><Card className="p-5"><p className="text-sm text-slate-500">Chưa có công việc cố định. / 目前沒有固定工作項目。</p></Card></div>

  const regular = data.items.filter(i => i.task.frequency !== 'adhoc')
  const done = regular.filter(i => i.finished).length
  const groups = (['daily', 'weekly', 'monthly', 'adhoc'] as const).map(f => [f, data.items.filter(i => i.task.frequency === f)] as const).filter(([, l]) => l.length)

  return (
    <div className="space-y-4">
      <Card className="p-4 flex items-center justify-between">
        <div>
          <div className="text-xs text-slate-500">{ddmm(data.today)}</div>
          <div className="font-semibold">Báo cáo công việc / 工作回報</div>
        </div>
        <div className="text-right">
          <div className="text-2xl font-bold text-indigo-600">{done}/{regular.length}</div>
          <div className="text-[11px] text-slate-500">Hoàn thành / 已完成</div>
        </div>
      </Card>
      <NotifyBindCard api={api} />
      {groups.map(([f, list]) => (
        <Card key={f} className="p-3 space-y-2">
          <div className="text-sm font-semibold text-slate-700 px-1">{FREQ[f]}</div>
          {list.map(i => (
            <TaskRow key={i.task.id} api={api} item={i} today={data.today}
              open={open === i.task.id} onToggle={() => setOpen(o => o === i.task.id ? null : i.task.id)} onDone={() => { setOpen(null); load() }} />
          ))}
        </Card>
      ))}
    </div>
  )
}

function TaskRow({ api, item, today, open, onToggle, onDone }: {
  api: string; item: Item; today: string; open: boolean; onToggle: () => void; onDone: () => void
}) {
  const { task, submission: s } = item
  const [files, setFiles] = useState<{ blob: Blob; url: string }[]>([])
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const finished = item.finished
  const times = Math.max(1, task.times ?? 1)
  const partial = !finished && item.done_count > 0  // 每期多次：已交部分，可再交下一次
  const overdue = !finished && item.due < today
  const fl = freqLabel(task)
  const need = task.require_photo ? Math.max(1, task.min_photos) : 0

  const urlsRef = useRef<string[]>([])
  useEffect(() => () => urlsRef.current.forEach(u => URL.revokeObjectURL(u)), [])

  async function pick(list: FileList | null) {
    if (!list) return
    const room = MAX_PHOTOS - files.length
    const picked = await Promise.all([...list].slice(0, room).map(async f => {
      const blob = await compress(f)
      const url = URL.createObjectURL(blob)
      urlsRef.current.push(url)
      return { blob, url }
    }))
    setFiles(x => [...x, ...picked])
    if (fileRef.current) fileRef.current.value = ''
  }

  async function submit() {
    if (files.length < need) { setErr(`Cần ít nhất ${need} ảnh / 至少需 ${need} 張照片`); return }
    setBusy(true); setErr('')
    const fd = new FormData()
    fd.append('task_id', task.id); fd.append('note', note)
    files.forEach((f, i) => fd.append('photos', f.blob, `photo-${i + 1}.jpg`))
    const r = await fetch(`${api}/tasks`, { method: 'POST', body: fd })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    if (!r.ok) { setErr(d.error ?? 'Gửi thất bại / 提交失敗'); return }
    setFiles([]); setNote('')
    onDone()
  }

  async function withdraw() {
    if (!s || !confirm('Rút lại báo cáo? / 確定撤回？')) return
    setBusy(true)
    const r = await fetch(`${api}/tasks`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: s.id }) })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    if (!r.ok) { setErr(d.error ?? 'Thất bại / 失敗'); return }
    onDone()
  }

  return (
    <div className={`rounded-xl border ${finished ? 'bg-emerald-50/50 border-emerald-200' : overdue ? 'border-rose-200' : 'bg-white'}`}>
      <button onClick={onToggle} className="w-full flex items-start gap-3 p-3 text-left">
        {finished ? <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-600" /> : <Circle className="h-6 w-6 shrink-0 text-slate-300" />}
        <div className="min-w-0 flex-1">
          <div className={`font-medium ${finished ? 'text-slate-500' : ''}`}>{task.title}</div>
          <div className="text-xs text-slate-500 flex flex-wrap gap-x-2">
            {task.frequency !== 'daily' && <span><span data-lang="vi">{fl.vi}</span><span data-lang="both"> / </span><span data-lang="zh">{fl.zh}</span></span>}
            {times > 1 && <span className="font-medium text-indigo-600">{Math.min(item.done_count, times)}/{times}</span>}
            {task.frequency !== 'daily' && task.frequency !== 'adhoc' && <span className={overdue ? 'text-rose-600 font-medium' : ''}>Hạn / 期限 {ddmm(item.due)}</span>}
            {need > 0 && <span>📷 ≥{need}</span>}
            {task.shared && <span>Một người làm là đủ / 一人完成即可</span>}
            {s && <span>{s.employee_name}</span>}
          </div>
        </div>
        {s && <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${STATUS[s.status][1]}`}>{STATUS[s.status][0]}</span>}
      </button>

      {open && (
        <div className="px-3 pb-3 space-y-3">
          {task.description && <p className="text-sm text-slate-600 whitespace-pre-wrap">{task.description}</p>}
          {s?.status === 'rejected' && s.review_note && (
            <p className="text-sm text-rose-700 flex gap-1.5"><AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />{s.review_note}</p>
          )}
          {(finished || partial) && s && (
            <div className="space-y-2">
              {s.note && <p className="text-sm whitespace-pre-wrap">{s.note}</p>}
              <div className="grid grid-cols-3 gap-2">
                {s.photo_urls.filter(Boolean).map(u => (
                  <a key={u} href={u} target="_blank" rel="noreferrer"><img src={u} alt="" className="w-full aspect-square object-cover rounded-lg border" /></a>
                ))}
              </div>
              <div className="text-xs text-slate-500">{new Date(s.created_at).toLocaleString('vi-VN')}</div>
              {s.mine && s.status === 'submitted' && (
                <Button size="sm" variant="outline" onClick={withdraw} disabled={busy} className="gap-1"><Undo2 className="h-4 w-4" />Rút lại / 撤回</Button>
              )}
            </div>
          )}
          {!finished && (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2">
                {files.map((f, i) => (
                  <div key={f.url} className="relative">
                    <img src={f.url} alt="" className="w-full aspect-square object-cover rounded-lg border" />
                    <button onClick={() => setFiles(x => x.filter((_, j) => j !== i))} className="absolute top-1 right-1 h-6 w-6 rounded-full bg-black/60 text-white flex items-center justify-center"><X className="h-4 w-4" /></button>
                  </div>
                ))}
                {files.length < MAX_PHOTOS && (
                  <button onClick={() => fileRef.current?.click()} className="aspect-square rounded-lg border-2 border-dashed flex flex-col items-center justify-center text-slate-500 text-xs gap-1">
                    <Camera className="h-6 w-6" />Chụp ảnh / 拍照
                  </button>
                )}
              </div>
              <input ref={fileRef} type="file" accept="image/*" capture="environment" multiple className="hidden" onChange={e => pick(e.target.files)} />
              <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} placeholder="Ghi chú (tuỳ chọn) / 備註（選填）"
                className="w-full px-3 py-2 rounded-xl border text-sm outline-none focus:ring-2 focus:ring-indigo-500" />
              {err && <p className="text-sm text-rose-600">{err}</p>}
              <Button onClick={submit} disabled={busy || files.length < need} className="w-full h-11 gap-1.5">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}Hoàn thành & gửi / 完成並提交
              </Button>
            </div>
          )}
          {err && finished && <p className="text-sm text-rose-600">{err}</p>}
        </div>
      )}
    </div>
  )
}

const CH_LABEL: Record<string, string> = { line: 'LINE', zalo: 'Zalo', telegram: 'Telegram', whatsapp: 'WhatsApp' }
interface ChannelData {
  bound: { channel: string; display_name: string }[]
  available: { channel: string; link: string; name?: string }[]
  code: string | null
  expires_at: string | null
}

// 未完成提醒綁定：取得綁定碼 → 傳給公司官方帳號（LINE／Zalo／Telegram／WhatsApp）
function NotifyBindCard({ api }: { api: string }) {
  const [d, setD] = useState<ChannelData | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async (code = false) => {
    const r = await fetch(`${api}/channels${code ? '?code=1' : ''}`)
    if (r.ok) setD(await r.json())
  }, [api])
  useEffect(() => { load() }, [load])
  if (!d || (d.available.length === 0 && d.bound.length === 0)) return null

  async function getCode() { setBusy(true); await load(true); setBusy(false); setOpen(true) }
  async function unbind(channel: string) {
    if (!confirm(`Huỷ liên kết ${CH_LABEL[channel]}? / 解除 ${CH_LABEL[channel]} 綁定？`)) return
    await fetch(`${api}/channels`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel }) })
    load()
  }
  const msg = d.code ? `NV${d.code}` : ''

  return (
    <Card className="p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Bell className="h-4 w-4 text-indigo-600" />
        <span className="font-semibold text-sm">Nhận nhắc nhở / 未完成提醒</span>
        {d.bound.length === 0 && <span className="text-[11px] px-1.5 rounded-full bg-amber-100 text-amber-700">Chưa liên kết / 未綁定</span>}
      </div>
      {d.bound.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {d.bound.map(b => (
            <span key={b.channel} className="text-xs px-2 py-1 rounded-full bg-emerald-100 text-emerald-700 inline-flex items-center gap-1">
              ✓ {CH_LABEL[b.channel] ?? b.channel}{b.display_name ? ` · ${b.display_name}` : ''}
              <button onClick={() => unbind(b.channel)} className="ml-0.5 text-emerald-800/60 hover:text-rose-600"><X className="h-3 w-3" /></button>
            </span>
          ))}
        </div>
      )}
      {d.available.length > 0 && (!open || !d.code ? (
        <Button size="sm" variant="outline" onClick={getCode} disabled={busy} className="gap-1">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}<span data-lang="vi">Liên kết {d.available.map(a => CH_LABEL[a.channel]).join(', ')}</span><span data-lang="both"> / </span><span data-lang="zh">綁定 {d.available.map(a => CH_LABEL[a.channel]).join('、')}</span>
        </Button>
      ) : (
        <div className="space-y-2 rounded-xl bg-slate-50 p-3">
          <p className="text-sm"><span data-lang="vi">Gửi mã này cho tài khoản chính thức của công ty (hiệu lực 30 phút):</span><br data-lang="both" /><span data-lang="zh">把這組碼傳給公司官方帳號（30 分鐘內有效）：</span></p>
          <div className="flex items-center gap-2">
            <code className="text-xl font-bold tracking-widest text-indigo-700">{msg}</code>
            <button onClick={() => navigator.clipboard?.writeText(msg)} className="p-1.5 rounded-md border bg-white"><Copy className="h-4 w-4" /></button>
          </div>
          <div className="flex flex-wrap gap-2">
            {d.available.map(a => a.link ? (
              <a key={a.channel} href={a.link} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 h-9 px-3 rounded-lg bg-indigo-600 text-white text-sm">
                {CH_LABEL[a.channel]}{a.name ? ` · ${a.name}` : ''}<ExternalLink className="h-3.5 w-3.5" />
              </a>
            ) : (
              <span key={a.channel} className="inline-flex items-center h-9 px-3 rounded-lg border text-sm text-slate-600">{CH_LABEL[a.channel]}{a.name ? ` · ${a.name}` : ''}</span>
            ))}
          </div>
          <p className="text-[11px] text-slate-500">Sau khi gửi, bấm “Làm mới”. / 傳送後按「重新整理」。</p>
          <Button size="sm" variant="ghost" onClick={() => { setOpen(false); load() }}>Làm mới / 重新整理</Button>
        </div>
      ))}
    </Card>
  )
}
