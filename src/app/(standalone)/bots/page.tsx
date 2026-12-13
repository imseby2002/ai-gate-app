'use client'

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'

type Engine = 'claude' | 'gemini'
interface Task {
  id: string; engine: Engine; prompt: string; status: string
  result: string | null; error: string | null; created_at: string; finished_at: string | null
}
interface Runner { id: string; name: string; engines: string[]; paired_at: string | null; last_seen_at: string | null; pair_expires_at?: string | null }

const STATUS: Record<string, { label: string; cls: string }> = {
  queued:    { label: '排隊中', cls: 'bg-slate-100 text-slate-700' },
  running:   { label: '執行中', cls: 'bg-blue-100 text-blue-700' },
  done:      { label: '完成',   cls: 'bg-emerald-100 text-emerald-700' },
  failed:    { label: '失敗',   cls: 'bg-rose-100 text-rose-700' },
  cancelled: { label: '已取消', cls: 'bg-slate-100 text-slate-400' },
}

const ONLINE_MS = 2 * 60_000
const isOnline = (r: Runner) => !!r.last_seen_at && Date.now() - new Date(r.last_seen_at).getTime() < ONLINE_MS

export default function BotsPage() {
  const [tasks, setTasks] = useState<Task[]>([])
  const [runners, setRunners] = useState<Runner[]>([])
  const [canManage, setCanManage] = useState(false)
  const [engine, setEngine] = useState<Engine>('claude')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [runnerName, setRunnerName] = useState('')
  const [pairCode, setPairCode] = useState<{ code: string; expiresAt: string } | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const [t, r] = await Promise.all([fetch('/api/bots/tasks'), fetch('/api/bots/runners')])
    const tj = await t.json().catch(() => ({}))
    const rj = await r.json().catch(() => ({}))
    if (!t.ok) { setError(tj.error ?? '載入失敗'); return }
    setTasks(tj.tasks ?? [])
    setRunners(rj.runners ?? [])
    setCanManage(!!rj.canManage)
  }, [])

  useEffect(() => {
    const first = setTimeout(load, 0)
    const timer = setInterval(load, 5000)
    return () => { clearTimeout(first); clearInterval(timer) }
  }, [load])

  async function submit() {
    if (!prompt.trim()) return
    setBusy(true); setError('')
    const res = await fetch('/api/bots/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ engine, prompt }) })
    const j = await res.json().catch(() => ({}))
    setBusy(false)
    if (!res.ok) { setError(j.error ?? '送出失敗'); return }
    setPrompt('')
    load()
  }

  async function cancel(id: string) {
    await fetch(`/api/bots/tasks/${id}`, { method: 'DELETE' })
    load()
  }

  async function addRunner() {
    setError('')
    const res = await fetch('/api/bots/runners', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: runnerName }) })
    const j = await res.json().catch(() => ({}))
    if (!res.ok) { setError(j.error ?? '新增失敗'); return }
    setPairCode({ code: j.code, expiresAt: j.expiresAt })
    setRunnerName('')
    load()
  }

  async function removeRunner(id: string) {
    if (!confirm('移除後這台電腦的 Runner 會立即失效，確定？')) return
    await fetch('/api/bots/runners', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
    load()
  }

  const online = runners.filter(r => r.paired_at && isOnline(r))
  const engineReady = online.some(r => r.engines.includes(engine))

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-6">
      <div>
        <h1 className="text-2xl font-bold">🤖 Agent Bot</h1>
        <p className="text-sm text-muted-foreground mt-1">
          任務由公司電腦上的 Runner 執行，使用該電腦已登入的 Claude／Gemini 月租帳號額度，不扣 API 點數。
        </p>
      </div>

      {error && <div className="rounded-lg bg-rose-50 text-rose-700 text-sm px-4 py-2">{error}</div>}

      <Card className="p-4 space-y-3">
        <div className="flex items-center gap-2">
          {(['claude', 'gemini'] as Engine[]).map(e => (
            <Button key={e} size="sm" variant={engine === e ? 'default' : 'outline'} onClick={() => setEngine(e)}>
              {e === 'claude' ? 'Claude' : 'Gemini'}
            </Button>
          ))}
          <span className={`ml-auto text-xs ${engineReady ? 'text-emerald-600' : 'text-amber-600'}`}>
            {engineReady ? '● Runner 上線中' : '○ 目前沒有可執行此引擎的 Runner 上線，任務會先排隊'}
          </span>
        </div>
        <Textarea value={prompt} onChange={e => setPrompt(e.target.value)} rows={5} placeholder="輸入要交給 Bot 的任務，例如：幫我把下面的客訴整理成三點重點並擬一封回覆信…" />
        <div className="flex justify-end">
          <Button onClick={submit} disabled={busy || !prompt.trim()}>{busy ? '送出中…' : '送出任務'}</Button>
        </div>
      </Card>

      <div className="space-y-2">
        <h2 className="font-semibold">我的任務</h2>
        {tasks.length === 0 && <p className="text-sm text-muted-foreground">還沒有任務</p>}
        {tasks.map(t => {
          const st = STATUS[t.status] ?? STATUS.queued
          const open = openId === t.id
          return (
            <Card key={t.id} className="p-3">
              <div className="flex items-start gap-2 cursor-pointer" onClick={() => setOpenId(open ? null : t.id)}>
                <Badge variant="outline">{t.engine}</Badge>
                <span className={`text-xs px-2 py-0.5 rounded ${st.cls}`}>{st.label}</span>
                <span className="text-sm flex-1 line-clamp-2 whitespace-pre-wrap">{t.prompt}</span>
                <span className="text-xs text-muted-foreground shrink-0">{new Date(t.created_at).toLocaleString()}</span>
              </div>
              {open && (
                <div className="mt-3 space-y-2">
                  {t.result && <pre className="text-sm whitespace-pre-wrap bg-muted rounded p-3 max-h-[60vh] overflow-auto">{t.result}</pre>}
                  {t.error && <p className="text-sm text-rose-600">{t.error}</p>}
                  <div className="flex gap-2">
                    {t.result && <Button size="sm" variant="outline" onClick={() => navigator.clipboard.writeText(t.result ?? '')}>複製結果</Button>}
                    {t.status === 'queued' && <Button size="sm" variant="outline" onClick={() => cancel(t.id)}>取消</Button>}
                  </div>
                </div>
              )}
            </Card>
          )
        })}
      </div>

      <Card className="p-4 space-y-3">
        <h2 className="font-semibold">公司 Runner</h2>
        {runners.length === 0 && <p className="text-sm text-muted-foreground">尚未配對任何電腦</p>}
        {runners.map(r => (
          <div key={r.id} className="flex items-center gap-2 text-sm">
            <span className={r.paired_at && isOnline(r) ? 'text-emerald-600' : 'text-slate-400'}>●</span>
            <span className="font-medium">{r.name}</span>
            <span className="text-muted-foreground">{r.paired_at ? (r.engines.join('、') || '無引擎') : '等待配對'}</span>
            {r.last_seen_at && <span className="text-xs text-muted-foreground">最後上線 {new Date(r.last_seen_at).toLocaleString()}</span>}
            {canManage && <Button size="sm" variant="ghost" className="ml-auto" onClick={() => removeRunner(r.id)}>移除</Button>}
          </div>
        ))}
        {canManage && (
          <div className="border-t pt-3 space-y-2">
            <div className="flex gap-2">
              <Input value={runnerName} onChange={e => setRunnerName(e.target.value)} placeholder="電腦名稱（例：辦公室 Mac）" />
              <Button onClick={addRunner}>產生配對碼</Button>
            </div>
            {pairCode && (
              <div className="text-sm bg-muted rounded p-3 space-y-1">
                <div>配對碼：<span className="font-mono font-bold text-lg">{pairCode.code}</span>（{new Date(pairCode.expiresAt).toLocaleTimeString()} 前有效）</div>
                <div>在那台電腦執行：</div>
                <pre className="font-mono text-xs whitespace-pre-wrap">node worker/agent-bot-runner.mjs --pair {pairCode.code} --server {typeof window !== 'undefined' ? window.location.origin : ''}</pre>
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  )
}
