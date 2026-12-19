'use client'

import { useRef, useState } from 'react'
import { Paperclip, Loader2, X, FileText, Sparkles, Languages } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'

export interface LogAttachment {
  path: string; name: string; type: string; size: number; url?: string
  uploaded_by?: string; uploaded_by_id?: string; uploaded_at?: string
}

const BUCKET = 'log-files'
const MAX = 50 * 1024 * 1024
const isImage = (a: LogAttachment) => a.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|bmp)$/i.test(a.name)
const when = (iso?: string) => (iso ? new Date(iso).toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '')
const who = (a: LogAttachment) => [a.uploaded_by, when(a.uploaded_at)].filter(Boolean).join(' · ')
const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

// 上傳圖片或文件，回傳附件清單（存檔時一併送出）
export function AttachmentPicker({ scope, value, onChange }: {
  scope: 'rd' | 'marketing'
  value: LogAttachment[]
  onChange: (v: LogAttachment[]) => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const upload = async (files: FileList | null) => {
    if (!files?.length) return
    setBusy(true); setErr('')
    const added: LogAttachment[] = []
    try {
      for (const file of Array.from(files)) {
        if (file.size > MAX) { setErr(`${file.name} 超過 50MB`); continue }
        const res = await fetch('/api/logs/upload-url', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope, name: file.name, size: file.size }),
        })
        const j = await res.json().catch(() => ({}))
        if (!res.ok) { setErr(j.error || `${file.name} 上傳失敗`); continue }
        const { error } = await createClient().storage.from(BUCKET)
          .uploadToSignedUrl(j.path, j.token, file, { contentType: file.type || 'application/octet-stream' })
        if (error) { setErr(`${file.name} 上傳失敗`); continue }
        added.push({ path: j.path, name: file.name, type: file.type, size: file.size })
      }
      if (added.length) onChange([...value, ...added])
    } finally {
      setBusy(false)
      if (ref.current) ref.current.value = ''
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => ref.current?.click()} disabled={busy}
          className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-gray-200 bg-white text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />}
          上傳圖片／文件
        </button>
        <span className="text-[11px] text-gray-400">每個檔案 50MB 以內</span>
        <input ref={ref} type="file" multiple className="hidden" onChange={e => upload(e.target.files)} />
      </div>
      {err && <div className="text-xs text-red-500">{err}</div>}
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map(a => (
            <span key={a.path} className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700">
              <FileText className="h-3 w-3 text-gray-400" />
              <span className="max-w-[180px] truncate">{a.name}</span>
              {a.uploaded_by && <span className="text-gray-400">· {a.uploaded_by}</span>}
              <button type="button" onClick={() => onChange(value.filter(x => x.path !== a.path))} className="text-gray-400 hover:text-red-500">
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

// 顯示附件：圖片顯示縮圖，其他檔案顯示下載連結
export function AttachmentList({ items }: { items?: LogAttachment[] }) {
  if (!items?.length) return null
  const imgs = items.filter(isImage)
  const docs = items.filter(a => !isImage(a))
  return (
    <div className="mt-2 space-y-2">
      {imgs.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {imgs.map(a => a.url ? (
            <a key={a.path} href={a.url} target="_blank" rel="noreferrer" title={[a.name, who(a)].filter(Boolean).join('\n')} className="block w-20">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={a.url} alt={a.name} className="h-20 w-20 rounded-lg border border-gray-200 object-cover hover:opacity-90" />
              {a.uploaded_by && <span className="block truncate text-[10px] text-gray-400 mt-0.5">{a.uploaded_by}</span>}
            </a>
          ) : null)}
        </div>
      )}
      {docs.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {docs.map(a => (
            <a key={a.path} href={a.url} target="_blank" rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-gray-50 px-2 py-1 text-xs text-blue-700 hover:bg-gray-100">
              <FileText className="h-3 w-3" />
              <span className="max-w-[220px] truncate">{a.name}</span>
              <span className="text-gray-400">{kb(a.size)}</span>
              {who(a) && <span className="text-gray-400">· {who(a)}</span>}
            </a>
          ))}
        </div>
      )}
    </div>
  )
}

// AI 分析：讀日誌內容與附件產出分析，結果存回日誌，所有人都看得到
export function LogAiAnalysis({ scope, id, analysis, at, by, onDone }: {
  scope: 'rd' | 'marketing'
  id: string
  analysis?: string | null
  at?: string | null
  by?: string | null
  onDone?: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [err, setErr] = useState('')
  const [skipped, setSkipped] = useState<string[]>([])

  const run = async () => {
    if (analysis && !confirm('重新分析會覆蓋目前的 AI 分析，並再用一次 AI 額度，確定？')) return
    setBusy(true); setErr(''); setSkipped([])
    try {
      const res = await fetch('/api/logs/analyze', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, id }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error || 'AI 分析失敗'); return }
      setSkipped(j.skipped ?? [])
      setOpen(true)
      onDone?.()
    } finally { setBusy(false) }
  }

  return (
    <div className="mt-2">
      <div className="flex items-center gap-2 flex-wrap">
        <button type="button" onClick={run} disabled={busy}
          className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-indigo-200 bg-indigo-50 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50">
          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
          {busy ? 'AI 分析中…' : analysis ? '重新 AI 分析' : 'AI 分析'}
        </button>
        {analysis && (
          <button type="button" onClick={() => setOpen(v => !v)} className="text-[11px] text-indigo-600 hover:underline">
            {open ? '收合分析' : '查看 AI 分析'}
          </button>
        )}
        {analysis && at && <span className="text-[11px] text-gray-400">{by ? `${by} · ` : ''}{when(at)}</span>}
        {err && <span className="text-[11px] text-red-500">{err}</span>}
      </div>
      {open && analysis && (
        <div className="mt-2 rounded-lg border border-indigo-100 bg-indigo-50/40 p-3 text-xs sm:text-sm text-gray-800 whitespace-pre-wrap leading-relaxed">
          {analysis}
          {skipped.length > 0 && <div className="mt-2 text-[11px] text-amber-600">未納入分析：{skipped.join('、')}</div>}
        </div>
      )}
    </div>
  )
}

const TR_LABEL: Record<string, { go: string; orig: string; show: string; busy: string }> = {
  'zh-TW': { go: '翻成中文', orig: '看原文', show: '看中文', busy: '翻譯中…' },
  vi: { go: 'Dịch sang tiếng Việt', orig: 'Xem bản gốc', show: 'Xem bản dịch', busy: 'Đang dịch…' },
  en: { go: 'Translate to English', orig: 'Show original', show: 'Show translation', busy: 'Translating…' },
}

// 翻譯日誌標題與內容；日誌表裡的紀錄會快取，下次直接顯示
export function LogTranslate({ scope, id, title, summary, target, cached }: {
  scope: 'rd' | 'marketing'
  id: string
  title: string
  summary: string
  target: string
  cached?: { title: string; summary: string } | null
}) {
  const lang = TR_LABEL[target] ? target : 'zh-TW'
  const L = TR_LABEL[lang]
  const [tr, setTr] = useState<{ title: string; summary: string } | null>(cached ?? null)
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const run = async () => {
    if (tr) { setShow(v => !v); return }
    setBusy(true); setErr('')
    try {
      const res = await fetch('/api/logs/translate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, id, title, summary, target: lang }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error || '翻譯失敗'); return }
      setTr({ title: j.title, summary: j.summary }); setShow(true)
    } finally { setBusy(false) }
  }

  return (
    <div className="mt-2">
      <button type="button" onClick={run} disabled={busy}
        className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-emerald-200 bg-emerald-50 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-50">
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Languages className="h-3 w-3" />}
        {busy ? L.busy : tr ? (show ? L.orig : L.show) : L.go}
      </button>
      {err && <span className="ml-2 text-[11px] text-red-500">{err}</span>}
      {show && tr && (
        <div className="mt-2 rounded-lg border border-emerald-100 bg-emerald-50/40 p-3 text-xs sm:text-sm text-gray-800 leading-relaxed">
          {tr.title && <div className="font-semibold mb-1">{tr.title}</div>}
          <div className="whitespace-pre-wrap">{tr.summary}</div>
        </div>
      )}
    </div>
  )
}
