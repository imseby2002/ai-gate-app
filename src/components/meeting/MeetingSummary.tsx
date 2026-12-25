'use client'

// 會議 AI 整理：總結、重點、決議、待辦、未決問題、各議題
import { useCallback, useEffect, useState } from 'react'
import { Loader2, Sparkles, RefreshCw, X, Copy, Check, FileText } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { MeetingSummary as Summary } from '@/app/api/meeting/summary/route'
import { buildDocx, type DocBlock } from '@/lib/docx/simple'

interface State { summary: Summary | null; at: string | null; lines: number; total: number }

function toText(s: Summary, title: string) {
  const sec = (h: string, items: string[]) => (items.length ? `【${h}】\n${items.map(i => `・${i}`).join('\n')}\n` : '')
  return [
    `${title}｜AI 會議整理`,
    s.overview ? `【總結】\n${s.overview}\n` : '',
    sec('重點', s.key_points),
    sec('決議', s.decisions),
    s.action_items.length ? `【待辦】\n${s.action_items.map(a => `・${a.task}${a.owner ? `（負責：${a.owner}）` : ''}${a.due ? `（期限：${a.due}）` : ''}`).join('\n')}\n` : '',
    sec('待確認問題', s.open_questions),
    s.topics.length ? `【議題】\n${s.topics.map(t => `・${t.title}：${t.summary}`).join('\n')}\n` : '',
  ].filter(Boolean).join('\n')
}

const fmtDT = (iso: string) => new Date(iso).toLocaleString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

function exportWord(s: Summary, title: string, meetingAt: string | undefined, at: string | null, lines: number) {
  const b: DocBlock[] = [{ kind: 'title', text: `${title}｜AI 會議整理` }]
  b.push({ kind: 'para', muted: true, text: [meetingAt ? `會議時間：${fmtDT(meetingAt)}` : '', at ? `整理時間：${fmtDT(at)}（${lines} 句逐字稿）` : ''].filter(Boolean).join('　') })
  const list = (h: string, items: string[]) => { if (items.length) { b.push({ kind: 'heading', text: h }); items.forEach(t => b.push({ kind: 'bullet', text: t })) } }
  if (s.overview) { b.push({ kind: 'heading', text: '總結' }, { kind: 'para', text: s.overview }) }
  list('重點', s.key_points)
  list('決議', s.decisions)
  if (s.action_items.length) {
    b.push({ kind: 'heading', text: '待辦' }, { kind: 'table', head: ['事項', '負責人', '期限'], rows: s.action_items.map(a => [a.task, a.owner || '—', a.due || '—']), widths: [5600, 1700, 1700] })
  }
  list('待確認問題', s.open_questions)
  if (s.topics.length) { b.push({ kind: 'heading', text: '各議題' }); s.topics.forEach(t => b.push({ kind: 'bullet', text: t.summary ? `${t.title}：${t.summary}` : t.title })) }
  b.push({ kind: 'para', muted: true, text: '由 AI 依語音辨識逐字稿整理，可能有誤；重要數字請對照逐字稿。' })
  const url = URL.createObjectURL(buildDocx(b))
  const a = document.createElement('a')
  a.href = url
  a.download = `${title.replace(/[\\/:*?"<>|]/g, '_')}_AI會議整理.docx`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function MeetingSummary({ meetingId, title, meetingAt, liveLines, onClose }: { meetingId: string; title: string; meetingAt?: string; liveLines: number; onClose: () => void }) {
  const [st, setSt] = useState<State | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [copied, setCopied] = useState(false)

  const generate = useCallback(async () => {
    setBusy(true); setErr('')
    try {
      const r = await fetch('/api/meeting/summary', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ meetingId }) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { setErr(j.error || 'AI 整理失敗'); return }
      setSt(j)
    } catch { setErr('AI 整理失敗') } finally { setBusy(false) }
  }, [meetingId])

  useEffect(() => {
    let alive = true
    fetch(`/api/meeting/summary?meetingId=${meetingId}`)
      .then(r => r.json())
      .then(j => {
        if (!alive) return
        setSt(j)
        if (!j.summary && j.total > 0) generate()
      })
      .catch(() => { if (alive) setErr('讀取失敗') })
    return () => { alive = false }
  }, [meetingId, generate])

  const s = st?.summary
  const newer = Math.max(liveLines, st?.total ?? 0) - (st?.lines ?? 0)
  const List = ({ title: h, items }: { title: string; items: string[] }) => items.length ? (
    <div>
      <h4 className="text-xs font-semibold text-muted-foreground mb-1">{h}</h4>
      <ul className="list-disc pl-5 space-y-0.5 text-sm">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </div>
  ) : null

  return (
    <div className="rounded-lg border border-blue-200 bg-blue-50/40 dark:border-blue-900 dark:bg-blue-950/20 p-3 space-y-3 max-h-[60vh] overflow-y-auto">
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles className="h-4 w-4 text-blue-600 dark:text-blue-400" />
        <span className="font-semibold text-sm">AI 會議整理</span>
        {st?.at && <span className="text-xs text-muted-foreground">整理於 {new Date(st.at).toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}・{st.lines} 句</span>}
        {s && newer > 0 && !busy && <span className="text-xs text-amber-600">之後又多了 {newer} 句</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {s && (
            <Button size="sm" variant="outline" className="h-7 gap-1" onClick={() => { navigator.clipboard.writeText(toText(s, title)); setCopied(true); setTimeout(() => setCopied(false), 1500) }}>
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}複製
            </Button>
          )}
          {s && (
            <Button size="sm" variant="outline" className="h-7 gap-1" onClick={() => exportWord(s, title, meetingAt, st?.at ?? null, st?.lines ?? 0)}>
              <FileText className="h-3.5 w-3.5" />匯出 Word
            </Button>
          )}
          <Button size="sm" variant="outline" className="h-7 gap-1" onClick={generate} disabled={busy || (st?.total ?? 0) + liveLines === 0}>
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />{s ? '重新整理' : '開始整理'}
          </Button>
          <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={onClose} aria-label="關閉"><X className="h-4 w-4" /></Button>
        </div>
      </div>

      {err && <p className="text-sm text-red-500">{err}</p>}
      {busy && <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />AI 正在整理整場逐字稿，長會議約需 1～2 分鐘…</p>}
      {!busy && !s && !err && st && st.total === 0 && <p className="text-sm text-muted-foreground">這場會議還沒有逐字稿。</p>}

      {s && (
        <div className="space-y-3">
          {s.overview && <p className="text-sm leading-relaxed">{s.overview}</p>}
          <List title="重點" items={s.key_points} />
          <List title="決議" items={s.decisions} />
          {s.action_items.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold text-muted-foreground mb-1">待辦</h4>
              <table className="w-full text-sm">
                <thead className="text-xs text-muted-foreground"><tr><th className="text-left font-normal py-0.5">事項</th><th className="text-left font-normal w-28">負責人</th><th className="text-left font-normal w-28">期限</th></tr></thead>
                <tbody>{s.action_items.map((a, i) => (
                  <tr key={i} className="border-t align-top"><td className="py-1 pr-2">{a.task}</td><td className="py-1 pr-2">{a.owner || '—'}</td><td className="py-1">{a.due || '—'}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
          <List title="待確認問題" items={s.open_questions} />
          {s.topics.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold text-muted-foreground mb-1">各議題</h4>
              <div className="space-y-1.5">{s.topics.map((t, i) => (
                <div key={i} className="text-sm"><span className="font-medium">{t.title}</span>{t.summary && <span className="text-muted-foreground">：{t.summary}</span>}</div>
              ))}</div>
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">由 AI 依語音辨識逐字稿整理，可能有誤；重要數字請對照逐字稿。</p>
        </div>
      )}
    </div>
  )
}
