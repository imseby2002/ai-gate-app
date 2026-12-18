'use client'

import { useRef, useState } from 'react'
import { Paperclip, Loader2, X, FileText } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'

export interface LogAttachment { path: string; name: string; type: string; size: number; url?: string }

const BUCKET = 'log-files'
const MAX = 50 * 1024 * 1024
const isImage = (a: LogAttachment) => a.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|bmp)$/i.test(a.name)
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
            <a key={a.path} href={a.url} target="_blank" rel="noreferrer" title={a.name}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={a.url} alt={a.name} className="h-20 w-20 rounded-lg border border-gray-200 object-cover hover:opacity-90" />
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
            </a>
          ))}
        </div>
      )}
    </div>
  )
}
