'use client'
import { useEffect, useState, useCallback } from 'react'
import { MessageSquare, Copy, Check, RefreshCw, CheckCircle2, X } from 'lucide-react'

interface Draft {
  id: string
  platform: string
  reservation_id: string | null
  guest_name: string | null
  content: string | null
  msg_created_at: string | null
  draft_reply: string | null
  draft_provider: string | null
  draft_status: string
  created_at: string
}

const PLATFORM_NAME: Record<string, string> = {
  booking_com: 'Booking.com', agoda: 'Agoda', trip_com: 'Trip.com', asiayo: 'AsiaYo', expedia: 'Expedia',
}

export default function CsDraftsPage() {
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [filter, setFilter] = useState<'new' | 'all'>('new')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [edited, setEdited] = useState<Record<string, string>>({})

  const load = useCallback(async () => {
    setLoading(true); setErr('')
    try {
      const url = filter === 'new' ? '/api/booking/cs-drafts?status=new' : '/api/booking/cs-drafts'
      const r = await fetch(url)
      const d = await r.json()
      if (!r.ok) throw new Error(d.error || '讀取失敗')
      setDrafts(d.drafts || [])
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
    finally { setLoading(false) }
  }, [filter])

  useEffect(() => { load() }, [load])

  async function patch(id: string, body: Record<string, unknown>) {
    const r = await fetch('/api/booking/cs-drafts', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...body }),
    })
    if (!r.ok) { const d = await r.json().catch(() => ({})); setErr(d.error || '更新失敗'); return false }
    return true
  }

  async function copy(d: Draft) {
    const text = edited[d.id] ?? d.draft_reply ?? ''
    try { await navigator.clipboard.writeText(text); setCopiedId(d.id); setTimeout(() => setCopiedId(null), 1500) } catch {}
    // 複製的同時把編輯過的草稿存回
    if (edited[d.id] != null && edited[d.id] !== d.draft_reply) await patch(d.id, { draft_reply: edited[d.id] })
  }

  async function mark(d: Draft, status: 'sent' | 'dismissed') {
    const ok = await patch(d.id, { draft_status: status, ...(edited[d.id] != null ? { draft_reply: edited[d.id] } : {}) })
    if (ok) setDrafts(prev => filter === 'new' ? prev.filter(x => x.id !== d.id) : prev.map(x => x.id === d.id ? { ...x, draft_status: status } : x))
  }

  return (
    <div className="max-w-3xl mx-auto p-4">
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-lg font-semibold flex items-center gap-2 text-gray-800">
          <MessageSquare className="h-5 w-5" /> 客服草稿
        </h1>
        <button onClick={load} className="flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
          <RefreshCw className="h-4 w-4" /> 重新整理
        </button>
      </div>

      <p className="text-xs text-gray-500 mb-3">
        連接器讀到各平台客人訊息後，AI 會先擬一則草稿放這裡。檢查/修改後按「複製」貼回該平台自己送出（目前不自動送）。
      </p>

      <div className="flex gap-2 mb-4">
        {(['new', 'all'] as const).map(f => (
          <button key={f} onClick={() => setFilter(f)}
            className={`px-3 py-1 rounded text-sm ${filter === f ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
            {f === 'new' ? '待處理' : '全部'}
          </button>
        ))}
      </div>

      {err && <div className="mb-3 text-sm text-red-600">錯誤：{err}</div>}
      {loading && <div className="text-sm text-gray-500">載入中…</div>}
      {!loading && drafts.length === 0 && <div className="text-sm text-gray-500">目前沒有草稿。</div>}

      <div className="space-y-3">
        {drafts.map(d => (
          <div key={d.id} className="border rounded-lg p-3 bg-white">
            <div className="flex items-center justify-between text-xs text-gray-500 mb-2">
              <span>
                <span className="font-medium text-gray-700">{d.guest_name || '住客'}</span>
                {' · '}{PLATFORM_NAME[d.platform] || d.platform}
                {d.reservation_id ? ` · 單號 ${d.reservation_id}` : ''}
              </span>
              <span>{d.msg_created_at ? new Date(d.msg_created_at).toLocaleString() : ''}</span>
            </div>

            <div className="text-sm text-gray-800 bg-gray-50 rounded p-2 mb-2 whitespace-pre-wrap">
              {d.content || '（無內容）'}
            </div>

            <label className="text-xs text-gray-500">AI 草稿{d.draft_provider ? `（${d.draft_provider}）` : ''}</label>
            <textarea
              className="w-full border rounded p-2 text-sm mt-1 min-h-[72px]"
              value={edited[d.id] ?? d.draft_reply ?? ''}
              onChange={e => setEdited(prev => ({ ...prev, [d.id]: e.target.value }))}
              placeholder={d.draft_reply == null ? '（AI 草稿產生失敗，可自行輸入）' : ''}
            />

            <div className="flex items-center gap-2 mt-2">
              <button onClick={() => copy(d)}
                className="flex items-center gap-1 px-3 py-1 rounded text-sm bg-indigo-600 text-white">
                {copiedId === d.id ? <><Check className="h-4 w-4" /> 已複製</> : <><Copy className="h-4 w-4" /> 複製</>}
              </button>
              <button onClick={() => mark(d, 'sent')}
                className="flex items-center gap-1 px-3 py-1 rounded text-sm bg-green-50 text-green-700 border border-green-200">
                <CheckCircle2 className="h-4 w-4" /> 標記已回覆
              </button>
              <button onClick={() => mark(d, 'dismissed')}
                className="flex items-center gap-1 px-3 py-1 rounded text-sm bg-gray-50 text-gray-600 border">
                <X className="h-4 w-4" /> 忽略
              </button>
              {filter === 'all' && d.draft_status !== 'new' && (
                <span className="text-xs text-gray-400 ml-auto">{d.draft_status === 'sent' ? '已回覆' : '已忽略'}</span>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
