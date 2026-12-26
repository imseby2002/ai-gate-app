'use client'

import { useEffect, useState } from 'react'
import { Loader2, Smartphone, Trash2 } from 'lucide-react'
import { useTranslations, useLocale } from 'next-intl'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { getOrCreateDeviceId } from '@/lib/accountDevices/client'
import type { UserDevice } from '@/lib/accountDevices/types'
import { MAX_DEVICES_PER_ACCOUNT } from '@/lib/accountDevices/constants'

export function DeviceManagementSection() {
  const t = useTranslations('Settings.devices')
  const locale = useLocale()
  const [loading, setLoading] = useState(true)
  const [max, setMax] = useState(MAX_DEVICES_PER_ACCOUNT)
  const [devices, setDevices] = useState<UserDevice[]>([])
  const [removingId, setRemovingId] = useState<string | null>(null)
  const currentDeviceId = getOrCreateDeviceId()

  useEffect(() => {
    fetch('/api/auth/devices').then(r => r.json()).then(data => {
      setMax(data.max ?? MAX_DEVICES_PER_ACCOUNT)
      setDevices(data.devices ?? [])
    }).finally(() => setLoading(false))
  }, [])

  async function remove(id: string) {
    setRemovingId(id)
    try {
      await fetch(`/api/auth/devices/${id}`, { method: 'DELETE' })
      setDevices(prev => prev.filter(d => d.id !== id))
    } finally {
      setRemovingId(null)
    }
  }

  return (
    <Card className="p-5">
      <div className="flex items-center gap-3 mb-1">
        <Smartphone className="h-5 w-5 text-primary" />
        <h3 className="font-bold">{t('title')}</h3>
      </div>
      <p className="text-muted-foreground text-sm mb-4">{t('desc', { max })}</p>

      {loading ? (
        <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
      ) : devices.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <div className="space-y-2">
          {devices.map(d => (
            <div key={d.id} className="flex items-center justify-between gap-3 rounded-lg border p-3">
              <div className="min-w-0">
                <div className="text-sm font-medium truncate">
                  {d.label || '—'}
                  {d.device_id === currentDeviceId && (
                    <span className="text-muted-foreground font-normal"> {t('current')}</span>
                  )}
                </div>
                <div className="text-xs text-muted-foreground">
                  {new Date(d.last_seen_at).toLocaleString(locale)}
                </div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => remove(d.id)} disabled={removingId === d.id}
                className="text-red-600 hover:text-red-700 shrink-0">
                {removingId === d.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                <span className="ml-1.5">{removingId === d.id ? t('removing') : t('remove')}</span>
              </Button>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
