'use client'

import { useState, useEffect, useCallback } from 'react'
import Link from 'next/link'
import { useTranslations, useLocale } from 'next-intl'
import { Loader2, Crown, CheckCircle2, Pause, Play, XCircle, RefreshCw, Scale } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'

const CURRENCIES = ['TWD', 'USD', 'VND']

interface Objective {
  key: string
  role_id: string
  new_role?: { name: string; description: string; tool_ids: string[] }
  objective: string
  why: string
  budget_amount: number
  deadline: string | null
  kpis: { name: string; target: number; unit: string }[]
}

interface Directive {
  id: string
  directive: string
  budget_amount: number
  budget_currency: string
  deadline: string | null
  status: string
  plan: {
    title?: string
    interpretation?: string
    summary?: string
    feasibility?: { verdict?: string; reason?: string; adjusted_target?: string }
    objectives?: Objective[]
    human_actions?: string[]
    new_role_suggestions?: { name: string; why: string }[]
    risks?: { risk: string; mitigation: string }[]
    report_cadence_days?: number
  }
  reports: { at: string; summary: string }[]
  last_error: string | null
  created_at: string
  autonomy: 'auto' | 'propose'
  reviews: Review[]
  pending_review: { at: string; assessment: string; actions: ReviewAction[] } | null
}

interface ReviewAction { type: string; reason: string; amount?: number; feedback?: string; objective?: string; new_role?: { name: string } }

interface Review {
  at: string
  assessment: string
  actions: ReviewAction[]
  status: 'applied' | 'proposed' | 'dismissed' | 'error'
  results?: { type: string; ok: boolean; message: string }[]
  error?: string
}

interface ChildMission {
  id: string
  directive_id: string
  role_id: string
  status: string
  budget_amount: number
  budget_spent: number
  kpis: { name: string; target: number; unit: string; current?: number | null }[]
  last_error: string | null
}

const STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'success' | 'warning'> = {
  planning: 'secondary', plan_ready: 'warning', executing: 'default', paused: 'warning',
  completed: 'success', cancelled: 'secondary', failed: 'destructive',
}

export default function DirectivesPanel() {
  const t = useTranslations('AgentDirective')
  const locale = useLocale()
  const dateLocale = locale === 'vi' ? 'vi-VN' : locale === 'en' ? 'en-US' : 'zh-TW'
  const [directives, setDirectives] = useState<Directive[]>([])
  const [missions, setMissions] = useState<ChildMission[]>([])
  const [roles, setRoles] = useState<{ id: string; label: string }[]>([])
  const [text, setText] = useState('')
  const [budget, setBudget] = useState('0')
  const [currency, setCurrency] = useState('TWD')
  const [deadline, setDeadline] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Record<string, string>>({})

  const apply = (data: { directives?: Directive[]; missions?: ChildMission[]; roles?: { id: string; label: string }[] }) => {
    setDirectives(data.directives ?? [])
    setMissions(data.missions ?? [])
    setRoles(data.roles ?? [])
  }
  const reload = useCallback(async () => {
    const res = await fetch('/api/agent/directives')
    if (res.ok) apply(await res.json())
  }, [])

  useEffect(() => {
    fetch('/api/agent/directives')
      .then(res => res.ok ? res.json() : null)
      .then(data => { if (data) apply(data) })
      .catch(() => {})
  }, [])

  const roleLabel = (id: string) => roles.find(r => r.id === id)?.label ?? id
  const statusLabel = (s: string) => t(`status_${s}`)

  const create = async () => {
    if (!text.trim()) return
    setBusy('create')
    setError(null)
    const res = await fetch('/api/agent/directives', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directive: text.trim(), budgetAmount: Number(budget) || 0, budgetCurrency: currency, deadline: deadline || null }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) setText('')
    else setError(data.error ?? `HTTP ${res.status}`)
    await reload()
    setBusy(null)
  }

  const act = async (id: string, action: string, extra: Record<string, unknown> = {}) => {
    if (action === 'cancel' && !window.confirm(t('confirmCancel'))) return
    setBusy(`${id}:${action}`)
    setError(null)
    const res = await fetch(`/api/agent/directives/${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, feedback: feedback[id], ...extra }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) setError(data.error ?? `HTTP ${res.status}`)
    else if (action === 'replan') setFeedback(f => ({ ...f, [id]: '' }))
    await reload()
    setBusy(null)
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Crown className="h-4 w-4" />{t('title')}</CardTitle>
          <CardDescription>{t('desc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Textarea value={text} onChange={e => setText(e.target.value)} placeholder={t('placeholder')} className="min-h-[80px]" />
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="text-sm space-y-1">
              <span className="text-muted-foreground">{t('budget')}</span>
              <div className="flex gap-1">
                <Input type="number" min={0} value={budget} onChange={e => setBudget(e.target.value)} />
                <select aria-label={t('budget')} value={currency} onChange={e => setCurrency(e.target.value)}
                  className="h-9 rounded-md border bg-background px-1 text-sm">
                  {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
            </label>
            <label className="text-sm space-y-1">
              <span className="text-muted-foreground">{t('deadline')}</span>
              <Input type="date" value={deadline} onChange={e => setDeadline(e.target.value)} />
            </label>
          </div>
          <Button disabled={busy === 'create' || !text.trim()} onClick={create}>
            {busy === 'create' ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Crown className="h-4 w-4 mr-1" />}
            {busy === 'create' ? t('planning') : t('submit')}
          </Button>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </CardContent>
      </Card>

      {directives.length === 0 && <p className="text-sm text-muted-foreground">{t('empty')}</p>}

      {directives.map(d => {
        const plan = d.plan ?? {}
        const children = missions.filter(m => m.directive_id === d.id)
        const spent = children.reduce((s, m) => s + (Number(m.budget_spent) || 0), 0)
        const isBusy = (a: string) => busy === `${d.id}:${a}`
        return (
          <Card key={d.id}>
            <CardHeader className="flex flex-row items-start justify-between space-y-0 gap-3">
              <div className="min-w-0">
                <CardTitle className="text-base">{plan.title || d.directive}</CardTitle>
                <CardDescription>
                  {d.directive} · {t('budgetLine', { spent, total: d.budget_amount, currency: d.budget_currency })}
                  {d.deadline ? ` · ${t('deadline')} ${d.deadline}` : ''} · {new Date(d.created_at).toLocaleDateString(dateLocale)}
                </CardDescription>
              </div>
              <Badge variant={STATUS_VARIANT[d.status] ?? 'secondary'}>{statusLabel(d.status)}</Badge>
            </CardHeader>
            <CardContent className="space-y-4 text-sm">
              {d.last_error && <p className="text-destructive">{d.last_error}</p>}
              {d.status === 'planning' && <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{t('planning')}</p>}

              {plan.interpretation && <p><span className="font-medium">{t('interpretation')}</span>{plan.interpretation}</p>}
              {plan.summary && <p className="text-muted-foreground whitespace-pre-wrap">{plan.summary}</p>}
              {plan.feasibility?.verdict && (
                <p>
                  <span className="font-medium">{t('feasibility')}</span>{t(`verdict_${plan.feasibility.verdict}`)}
                  {plan.feasibility.reason ? `：${plan.feasibility.reason}` : ''}
                  {plan.feasibility.adjusted_target ? `（${t('adjusted')}${plan.feasibility.adjusted_target}）` : ''}
                </p>
              )}

              {(plan.objectives ?? []).length > 0 && (
                <div className="space-y-2">
                  <div className="font-medium">{t('objectives')}</div>
                  {(plan.objectives ?? []).map(o => (
                    <div key={o.key} className="rounded-md border p-3 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="secondary">{o.key}</Badge>
                        <span className="font-medium">{o.new_role && !o.role_id ? t('newRole', { name: o.new_role.name }) : roleLabel(o.role_id)}</span>
                        <span className="text-muted-foreground">{t('objBudget', { amount: o.budget_amount, currency: d.budget_currency })}{o.deadline ? ` · ${o.deadline}` : ''}</span>
                      </div>
                      <p className="whitespace-pre-wrap">{o.objective}</p>
                      {o.kpis.length > 0 && <p className="text-muted-foreground">KPI：{o.kpis.map(k => `${k.name} ${k.target}${k.unit}`).join('、')}</p>}
                      {o.why && <p className="text-xs text-muted-foreground">{o.why}</p>}
                    </div>
                  ))}
                </div>
              )}

              {(plan.human_actions ?? []).length > 0 && (
                <div><div className="font-medium">{t('humanActions')}</div>
                  <ul className="list-disc pl-5">{(plan.human_actions ?? []).map((h, i) => <li key={i}>{h}</li>)}</ul></div>
              )}
              {(plan.new_role_suggestions ?? []).length > 0 && (
                <div><div className="font-medium">{t('newRoles')}</div>
                  <ul className="list-disc pl-5">{(plan.new_role_suggestions ?? []).map((r, i) => <li key={i}>{r.name}：{r.why}</li>)}</ul></div>
              )}
              {(plan.risks ?? []).length > 0 && (
                <div><div className="font-medium">{t('risks')}</div>
                  <ul className="list-disc pl-5">{(plan.risks ?? []).map((r, i) => <li key={i}>{r.risk}（{r.mitigation}）</li>)}</ul></div>
              )}

              {children.length > 0 && (
                <div className="space-y-2">
                  <div className="font-medium">{t('children')}</div>
                  {children.map(m => (
                    <Link key={m.id} href={`/agent/missions/${m.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 hover:bg-muted/50">
                      <span>{roleLabel(m.role_id)}</span>
                      <span className="text-muted-foreground">
                        {t('budgetLine', { spent: m.budget_spent, total: m.budget_amount, currency: d.budget_currency })}
                        {(m.kpis ?? []).length ? ` · ${(m.kpis ?? []).map(k => `${k.name} ${k.current ?? '—'}/${k.target}`).join('、')}` : ''}
                      </span>
                      <Badge variant={STATUS_VARIANT[m.status] ?? 'secondary'}>{statusLabel(m.status)}</Badge>
                    </Link>
                  ))}
                </div>
              )}

              {['executing', 'paused'].includes(d.status) && (
                <div className="rounded-md border p-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-medium flex items-center gap-1"><Scale className="h-4 w-4" />{t('autonomy')}</span>
                    <select
                      aria-label={t('autonomy')}
                      value={d.autonomy ?? 'auto'}
                      disabled={!!busy}
                      onChange={e => act(d.id, 'settings', { autonomy: e.target.value })}
                      className="h-8 rounded-md border bg-background px-2 text-sm"
                    >
                      <option value="auto">{t('autonomy_auto')}</option>
                      <option value="propose">{t('autonomy_propose')}</option>
                    </select>
                    {d.status === 'executing' && !d.pending_review && (
                      <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => act(d.id, 'review_now')}>
                        {isBusy('review_now') ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Scale className="h-4 w-4 mr-1" />}{t('reviewNow')}
                      </Button>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{t('autonomyHint')}</p>
                </div>
              )}

              {d.pending_review && (
                <div className="rounded-md border border-yellow-300 bg-yellow-50 dark:bg-yellow-950/30 p-3 space-y-2">
                  <div className="font-medium">{t('pendingReview')}</div>
                  <p className="whitespace-pre-wrap">{d.pending_review.assessment}</p>
                  <ul className="list-disc pl-5">
                    {d.pending_review.actions.map((a, i) => <li key={i}>{t(`action_${a.type}`)}：{a.reason}</li>)}
                  </ul>
                  <div className="flex gap-2">
                    <Button size="sm" disabled={!!busy} onClick={() => act(d.id, 'apply_review')}>
                      {isBusy('apply_review') ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <CheckCircle2 className="h-4 w-4 mr-1" />}{t('applyReview')}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => act(d.id, 'dismiss_review')}>
                      {isBusy('dismiss_review') ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <XCircle className="h-4 w-4 mr-1" />}{t('dismissReview')}
                    </Button>
                  </div>
                </div>
              )}

              {(d.reviews ?? []).length > 0 && (
                <details>
                  <summary className="cursor-pointer font-medium">{t('reviews', { n: d.reviews.length })}</summary>
                  <div className="space-y-2 mt-2">
                    {[...d.reviews].reverse().map(r => (
                      <div key={r.at} className="rounded-md bg-muted/50 p-3 space-y-1">
                        <div className="text-xs text-muted-foreground">{new Date(r.at).toLocaleString(dateLocale)} · {t(`review_${r.status}`)}</div>
                        {r.error ? <p className="text-destructive">{r.error}</p> : <p className="whitespace-pre-wrap">{r.assessment || t('noAdjust')}</p>}
                        {(r.results ?? []).map((x, i) => <p key={i}>{x.ok ? '✅' : '⚠️'} {x.message}</p>)}
                        {r.status !== 'applied' && r.actions.map((a, i) => <p key={i} className="text-muted-foreground">・{t(`action_${a.type}`)}：{a.reason}</p>)}
                      </div>
                    ))}
                  </div>
                </details>
              )}

              {(d.reports ?? []).length > 0 && (
                <details>
                  <summary className="cursor-pointer font-medium">{t('reports', { n: d.reports.length })}</summary>
                  <div className="space-y-2 mt-2">
                    {[...d.reports].reverse().map(r => (
                      <pre key={r.at} className="whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3 font-sans">{r.summary}</pre>
                    ))}
                  </div>
                </details>
              )}

              {(d.status === 'plan_ready' || d.status === 'failed') && (
                <div className="space-y-2">
                  <Textarea value={feedback[d.id] ?? ''} onChange={e => setFeedback(f => ({ ...f, [d.id]: e.target.value }))}
                    placeholder={t('feedbackPlaceholder')} className="min-h-[60px]" />
                  <div className="flex flex-wrap gap-2">
                    {d.status === 'plan_ready' && (
                      <Button size="sm" disabled={!!busy} onClick={() => act(d.id, 'approve')}>
                        {isBusy('approve') ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <CheckCircle2 className="h-4 w-4 mr-1" />}{t('approve')}
                      </Button>
                    )}
                    <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => act(d.id, 'replan')}>
                      {isBusy('replan') ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <RefreshCw className="h-4 w-4 mr-1" />}{t('replan')}
                    </Button>
                  </div>
                  {d.status === 'plan_ready' && <p className="text-xs text-muted-foreground">{t('approveHint')}</p>}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                {d.status === 'executing' && (
                  <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => act(d.id, 'pause')}>
                    {isBusy('pause') ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Pause className="h-4 w-4 mr-1" />}{t('pause')}
                  </Button>
                )}
                {d.status === 'paused' && (
                  <Button size="sm" disabled={!!busy} onClick={() => act(d.id, 'resume')}>
                    {isBusy('resume') ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Play className="h-4 w-4 mr-1" />}{t('resume')}
                  </Button>
                )}
                {!['completed', 'cancelled', 'planning'].includes(d.status) && (
                  <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => act(d.id, 'cancel')}>
                    {isBusy('cancel') ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <XCircle className="h-4 w-4 mr-1" />}{t('cancel')}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        )
      })}
    </div>
  )
}
