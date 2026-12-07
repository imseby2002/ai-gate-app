'use client'

import { useState, useEffect } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { Loader2, Sparkles, Copy, Check, ExternalLink } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'

const CHANNELS = ['fb', 'ig', 'line', 'tiktok', 'zalo'] as const
const CHANNEL_LABEL: Record<string, string> = { fb: 'Facebook', ig: 'Instagram', line: 'LINE', tiktok: 'TikTok / Shorts', zalo: 'Zalo' }

interface DraftRow {
  id: string
  topic: string
  channels: string[]
  outputs: Record<string, unknown>
  status: string
  created_at: string
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-7 px-2"
      onClick={async () => {
        await navigator.clipboard.writeText(text).catch(() => {})
        setDone(true)
        setTimeout(() => setDone(false), 1500)
      }}
    >
      {done ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
    </Button>
  )
}

function Block({ label, text }: { label: string; text: string }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <CopyButton text={text} />
      </div>
      <pre className="whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3 text-sm font-sans">{text}</pre>
    </div>
  )
}

export default function DraftsPanel() {
  const t = useTranslations('AgentDraft')
  const locale = useLocale()
  const dateLocale = locale === 'vi' ? 'vi-VN' : locale === 'en' ? 'en-US' : 'zh-TW'
  const [brandName, setBrandName] = useState<string | null>(null)
  const [items, setItems] = useState<DraftRow[]>([])
  const [request, setRequest] = useState('')
  const [channels, setChannels] = useState<string[]>(['fb'])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetch('/api/agent/drafts')
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (!data) return
        setBrandName(data.brandName ?? null)
        setItems(data.items ?? [])
      })
      .catch(() => {})
  }, [])

  const generate = async () => {
    if (!request.trim()) return
    setBusy(true)
    setError(null)
    const res = await fetch('/api/agent/drafts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request, channels }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) {
      setItems(prev => [...(data.items ?? []), ...prev])
      setRequest('')
    } else {
      setError(data.error ?? `HTTP ${res.status}`)
    }
    setBusy(false)
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Sparkles className="h-4 w-4" />{t('title')}</CardTitle>
          <CardDescription>{t('desc', { brand: brandName ?? t('noBrand') })}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Textarea
            placeholder={t('placeholder')}
            value={request}
            onChange={e => setRequest(e.target.value)}
            className="min-h-[80px]"
          />
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="text-muted-foreground">{t('channels')}</span>
            {CHANNELS.map(c => (
              <label key={c} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={channels.includes(c)}
                  onChange={e => setChannels(cs => e.target.checked ? [...cs, c] : cs.filter(x => x !== c))}
                />
                {CHANNEL_LABEL[c]}
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={busy || !request.trim()} onClick={generate}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Sparkles className="h-4 w-4 mr-1" />}
              {busy ? t('generating') : t('generate')}
            </Button>
            <a href="/mkt?tab=generate" className="text-xs text-primary underline inline-flex items-center gap-1">
              {t('reviewInMkt')}<ExternalLink className="h-3 w-3" />
            </a>
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </CardContent>
      </Card>

      {items.length === 0 && <p className="text-sm text-muted-foreground">{t('empty')}</p>}
      {items.map(item => {
        const script = typeof item.outputs.video_script === 'string' ? item.outputs.video_script : ''
        return (
          <Card key={item.id}>
            <CardHeader className="flex flex-row items-start justify-between space-y-0">
              <div>
                <CardTitle className="text-base">{item.topic}</CardTitle>
                <CardDescription>{new Date(item.created_at).toLocaleString(dateLocale)}</CardDescription>
              </div>
              <Badge variant={item.status === 'review' ? 'warning' : 'secondary'}>{t(`status_${item.status}`)}</Badge>
            </CardHeader>
            <CardContent className="space-y-3">
              {script && <Block label={t('videoScript')} text={script} />}
              {CHANNELS.map(c => {
                const ch = item.outputs[c] as { copy?: string; hashtags?: string[] } | undefined
                if (!ch?.copy) return null
                const text = [ch.copy, (ch.hashtags ?? []).map(h => h.startsWith('#') ? h : `#${h}`).join(' ')].filter(Boolean).join('\n\n')
                return <Block key={c} label={CHANNEL_LABEL[c]} text={text} />
              })}
            </CardContent>
          </Card>
        )
      })}
    </div>
  )
}
