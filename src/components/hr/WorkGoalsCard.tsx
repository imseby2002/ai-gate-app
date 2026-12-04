'use client'

// 員工專區「目標工作」：主管在 /work 指派給我的工作項目（有期限）— 回報進度、標記完成
import { useCallback, useEffect, useState } from 'react'
import { Loader2, CheckCircle2, Circle, Target, Send } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'

interface Goal {
  id: string; title: string; status: string; done: boolean; deadline: string | null; done_at: string | null
  reports: { id: string; author_name: string; content: string; kind: string; url: string | null; created_at: string }[]
}

const vnDate = (iso: string) => new Date(new Date(iso).getTime() + 7 * 3600_000).toISOString().slice(0, 10)
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`
const todayVN = () => vnDate(new Date().toISOString())

export function WorkGoalsCard({ api, onCount }: { api: string; onCount?: (n: number) => void }) {
  const [goals, setGoals] = useState<Goal[] | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const load = useCallback(() => fetch(`${api}/goals`).then(r => r.ok ? r.json() : { goals: [] }).catch(() => ({ goals: [] })).then(d => {
    setGoals(d.goals)
    onCount?.((d.goals as Goal[]).filter(g => !g.done).length)
  }), [api, onCount])
  useEffect(() => { void load() }, [load])

  async function post(body: Record<string, unknown>) {
    setBusy(true); setErr('')
    const r = await fetch(`${api}/goals`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const d = await r.json().catch(() => ({}))
    setBusy(false)
    if (!r.ok) { setErr(d.error ?? 'Lỗi / 失敗'); return false }
    await load()
    return true
  }

  if (!goals) return <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
  if (!goals.length) return null
  const today = todayVN()

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 font-semibold text-sm"><Target className="h-4 w-4 text-indigo-600" />Mục tiêu / 目標工作</div>
      {goals.map(g => {
        const due = g.deadline ? vnDate(g.deadline) : null
        const over = !g.done && !!due && due < today
        return (
          <Card key={g.id} className={`p-3 space-y-2 ${g.done ? 'opacity-70' : ''}`}>
            <button className="flex w-full items-start gap-2 text-left" onClick={() => { setOpen(open === g.id ? null : g.id); setText(''); setErr('') }}>
              {g.done ? <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" /> : <Circle className="h-5 w-5 shrink-0 text-gray-300" />}
              <span className={`flex-1 text-sm font-medium ${g.done ? 'line-through text-gray-500' : ''}`}>{g.title}</span>
              {due && !g.done && (
                <span className={`shrink-0 rounded-full px-2 text-[11px] ${over ? 'bg-rose-100 text-rose-700' : due === today ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-600'}`}>
                  {over ? 'Quá hạn / 已逾期' : 'Hạn / 期限'} {ddmm(due)}
                </span>
              )}
            </button>
            {g.status && <p className="text-xs text-gray-500">{g.status}</p>}
            {open === g.id && (
              <div className="space-y-2 border-t pt-2">
                {g.reports.length > 0 && (
                  <ul className="space-y-1">
                    {g.reports.map(r => (
                      <li key={r.id} className="text-xs text-gray-600">
                        <span className="font-medium">{r.author_name}</span>：{r.kind === 'link' && r.url ? <a href={r.url} target="_blank" rel="noreferrer" className="text-indigo-600 underline">{r.content || r.url}</a> : r.content}
                      </li>
                    ))}
                  </ul>
                )}
                {!g.done && (
                  <div className="flex gap-2">
                    <input value={text} onChange={e => setText(e.target.value)} placeholder="Báo cáo tiến độ / 回報進度"
                      className="h-9 min-w-0 flex-1 rounded-md border px-2 text-sm bg-white dark:bg-gray-900" />
                    <Button size="sm" disabled={busy || !text.trim()} onClick={async () => { if (await post({ item_id: g.id, action: 'report', content: text })) setText('') }}>
                      <Send className="h-4 w-4" />
                    </Button>
                  </div>
                )}
                <Button size="sm" variant={g.done ? 'outline' : 'default'} disabled={busy} className="w-full"
                  onClick={() => (g.done || confirm('Xác nhận hoàn thành? / 確認已完成？')) && post({ item_id: g.id, action: 'done', done: !g.done })}>
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : g.done ? 'Bỏ hoàn thành / 取消完成' : 'Hoàn thành / 標記完成'}
                </Button>
                {err && <p className="text-xs text-rose-600">{err}</p>}
              </div>
            )}
          </Card>
        )
      })}
    </div>
  )
}
