'use client'

import { useEffect, useState } from 'react'
import { Download, Share, Check } from 'lucide-react'

type BIPEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> }

export function InstallAppButton({ className = '' }: { className?: string }) {
  const [deferred, setDeferred] = useState<BIPEvent | null>(null)
  const [installed, setInstalled] = useState(false)
  const [showIosHint, setShowIosHint] = useState(false)

  useEffect(() => {
    const standalone = window.matchMedia?.('(display-mode: standalone)')?.matches
      || (navigator as any).standalone === true
    if (standalone) { setInstalled(true); return }

    const onPrompt = (e: Event) => { e.preventDefault(); setDeferred(e as BIPEvent) }
    const onInstalled = () => { setInstalled(true); setDeferred(null) }
    window.addEventListener('beforeinstallprompt', onPrompt)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  if (installed) {
    return (
      <span className={`inline-flex items-center gap-1 text-xs text-emerald-600 ${className}`}>
        <Check className="h-3.5 w-3.5" /> 已安裝為 App
      </span>
    )
  }

  const onClick = async () => {
    if (deferred) {
      await deferred.prompt()
      await deferred.userChoice.catch(() => {})
      setDeferred(null)
    } else {
      // iOS Safari / 不支援自動安裝 → 顯示手動加入教學
      setShowIosHint(v => !v)
    }
  }

  return (
    <span className="relative inline-block">
      <button
        onClick={onClick}
        className={`inline-flex items-center gap-1.5 rounded-lg border border-sky-300 text-sky-600 text-xs h-8 px-2.5 hover:bg-sky-50 dark:hover:bg-sky-950/20 ${className}`}
      >
        <Download className="h-3.5 w-3.5" /> 安裝APP
      </button>
      {showIosHint && (
        <div className="absolute right-0 z-50 mt-1 w-60 p-3 rounded-lg border bg-popover shadow-lg text-[11px] leading-relaxed text-foreground">
          <div className="font-semibold mb-1 flex items-center gap-1"><Share className="h-3.5 w-3.5" /> 安裝到手機主畫面</div>
          <p className="text-muted-foreground">
            iPhone：Safari 點下方「分享」→「加入主畫面」。<br />
            Android：Chrome 選單「⋮」→「安裝應用程式／加到主畫面」。
          </p>
          <button onClick={() => setShowIosHint(false)} className="mt-2 text-sky-600 font-medium">知道了</button>
        </div>
      )}
    </span>
  )
}
