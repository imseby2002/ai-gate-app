'use client'

// 手機中繼：配對 Android 手機（AI-GATE 手機中繼 App），由手機用個人 LINE 把表單通知自動發到指定聊天室／群組。
// 在表單「提交後通知」選「手機個人 LINE」並填聊天室名稱即可；這裡管理手機與看最近發送紀錄。
import { useCallback, useEffect, useState } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { Smartphone, Loader2, Trash2, RefreshCw, ChevronDown, ChevronUp } from 'lucide-react'

export interface PhoneRelayDevice { id: string; name: string; paired_at: string | null; last_seen_at: string | null; pair_expires_at: string | null }
interface PhoneRelayJob { id: string; device_id: string; chat_name: string; text: string; source: string; status: 'queued' | 'sending' | 'sent' | 'failed'; attempts: number; error: string | null; created_at: string; sent_at: string | null }

const ONLINE_MS = 3 * 60_000

export function usePhoneRelayDevices() {
  const [devices, setDevices] = useState<PhoneRelayDevice[]>([])
  const [jobs, setJobs] = useState<PhoneRelayJob[]>([])
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick(n => n + 1), [])
  useEffect(() => {
    let alive = true
    fetch('/api/phone-relay/devices').then(r => (r.ok ? r.json() : { devices: [], jobs: [] }))
      .then(d => { if (alive) { setDevices(d.devices ?? []); setJobs(d.jobs ?? []) } })
      .catch(() => {})
    return () => { alive = false }
  }, [tick])
  return { devices, jobs, reload }
}

export function PhoneRelayPanel({ devices, jobs, reload }: ReturnType<typeof usePhoneRelayDevices>) {
  const t = useTranslations('CsFormsPanel')
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [pair, setPair] = useState<{ code: string; expiresAt: string } | null>(null)
  const fmt = (iso: string) => new Date(iso).toLocaleString(locale === 'vi' ? 'vi-VN' : locale === 'en' ? 'en-US' : 'zh-TW', { hour12: false })
  const now = Date.now()

  async function addDevice() {
    setBusy(true)
    try {
      const r = await fetch('/api/phone-relay/devices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) { alert(d.error || t('phoneRelayFailed')); return }
      setPair({ code: d.code, expiresAt: d.expiresAt }); setName(''); reload()
    } finally { setBusy(false) }
  }
  async function removeDevice(id: string) {
    if (!confirm(t('phoneRelayConfirmRemove'))) return
    await fetch('/api/phone-relay/devices', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
    reload()
  }
  async function retryJob(jobId: string) {
    await fetch('/api/phone-relay/devices', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId }) })
    reload()
  }

  const paired = devices.filter(d => d.paired_at)
  const onlineCount = paired.filter(d => d.last_seen_at && now - Date.parse(d.last_seen_at) < ONLINE_MS).length
  const statusCls: Record<PhoneRelayJob['status'], string> = {
    queued: 'bg-gray-100 text-gray-600', sending: 'bg-blue-50 text-blue-700', sent: 'bg-emerald-50 text-emerald-700', failed: 'bg-rose-50 text-rose-700',
  }

  return (
    <div className="border rounded-lg bg-white">
      <button type="button" onClick={() => setOpen(o => !o)} className="w-full flex items-center gap-2 px-3 py-2 text-sm">
        <Smartphone className="h-4 w-4 text-gray-500" />
        <span className="font-medium text-gray-700">{t('phoneRelayTitle')}</span>
        <span className="text-xs text-gray-400">{t('phoneRelaySummary', { paired: paired.length, online: onlineCount })}</span>
        <span className="ml-auto">{open ? <ChevronUp className="h-4 w-4 text-gray-400" /> : <ChevronDown className="h-4 w-4 text-gray-400" />}</span>
      </button>
      {open && (
        <div className="border-t p-3 space-y-3 text-xs">
          <p className="text-gray-500">{t('phoneRelayDesc')}</p>

          <div className="space-y-1.5">
            {devices.length === 0 && <div className="text-gray-400">{t('phoneRelayNoDevice')}</div>}
            {devices.map(d => {
              const online = !!d.last_seen_at && now - Date.parse(d.last_seen_at) < ONLINE_MS
              return (
                <div key={d.id} className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
                  <span className={`h-2 w-2 rounded-full ${!d.paired_at ? 'bg-amber-400' : online ? 'bg-emerald-500' : 'bg-gray-300'}`} />
                  <span className="font-medium text-gray-700">{d.name || 'Android'}</span>
                  <span className="text-gray-400">
                    {!d.paired_at ? t('phoneRelayWaitingPair')
                      : d.last_seen_at ? t('phoneRelayLastSeen', { time: fmt(d.last_seen_at) }) : t('phoneRelayNeverSeen')}
                  </span>
                  <button type="button" onClick={() => removeDevice(d.id)} className="ml-auto text-gray-400 hover:text-rose-600" title={t('phoneRelayRemove')}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              )
            })}
          </div>

          <div className="flex items-center gap-2">
            <input value={name} onChange={e => setName(e.target.value)} placeholder={t('phoneRelayNamePlaceholder')}
              className="flex-1 rounded-lg border border-gray-300 px-2.5 py-1.5 text-xs" />
            <button type="button" onClick={addDevice} disabled={busy}
              className="px-3 py-1.5 rounded-lg bg-gray-800 text-white font-medium flex items-center gap-1 disabled:opacity-50">
              {busy && <Loader2 className="h-3 w-3 animate-spin" />}{t('phoneRelayAdd')}
            </button>
          </div>
          {pair && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 space-y-1">
              <div className="text-amber-800">{t('phoneRelayPairHint')}</div>
              <div className="text-2xl font-mono font-bold tracking-widest text-gray-800">{pair.code}</div>
              <div className="text-amber-700">{t('phoneRelayPairExpires', { time: fmt(pair.expiresAt) })}</div>
            </div>
          )}

          {jobs.length > 0 && (
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="font-medium text-gray-600">{t('phoneRelayRecent')}</span>
                <button type="button" onClick={reload} className="text-gray-400 hover:text-gray-600"><RefreshCw className="h-3.5 w-3.5" /></button>
              </div>
              {jobs.map(j => (
                <div key={j.id} className="rounded-lg border px-2.5 py-1.5 space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className={`px-1.5 py-0.5 rounded ${statusCls[j.status]}`}>{t(`phoneRelayStatus_${j.status}`)}</span>
                    <span className="text-gray-700">→ {j.chat_name}</span>
                    <span className="text-gray-400">{fmt(j.created_at)}</span>
                    {j.source && <span className="text-gray-400">{j.source}</span>}
                    {j.status === 'failed' && (
                      <button type="button" onClick={() => retryJob(j.id)} className="ml-auto text-blue-600 hover:underline">{t('phoneRelayRetry')}</button>
                    )}
                  </div>
                  {j.error && <div className="text-rose-600">{j.error}</div>}
                  <div className="text-gray-500 line-clamp-2 whitespace-pre-line">{j.text}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
