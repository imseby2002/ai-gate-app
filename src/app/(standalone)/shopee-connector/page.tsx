'use client'
import { useEffect, useState } from 'react'
import { Copy, Check } from 'lucide-react'

interface ShopeeConv {
  id: string; fromId: string; name: string | null; platform: string
  lastMessageAt: string | null; messageCount: number; lastText: string
}

export default function ShopeeConnectorPage() {
  const [code, setCode] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [left, setLeft] = useState(0)
  const [gen, setGen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [err, setErr] = useState('')
  const [convs, setConvs] = useState<ShopeeConv[] | null>(null)

  useEffect(() => {
    fetch('/api/connector/shopee/conversations').then(r => r.json()).then(d => setConvs(d.conversations || [])).catch(() => setConvs([]))
  }, [])

  useEffect(() => {
    if (!expiresAt) return
    const t = setInterval(() => {
      const s = Math.max(0, Math.round((expiresAt - Date.now()) / 1000))
      setLeft(s)
      if (s === 0) { setCode(null); setExpiresAt(null) }
    }, 1000)
    return () => clearInterval(t)
  }, [expiresAt])

  async function generate() {
    setGen(true); setErr('')
    try {
      const r = await fetch('/api/connector/shopee/pair-code', { method: 'POST' })
      const d = await r.json()
      if (!r.ok) { setErr(d.error || '產生失敗'); return }
      setCode(d.code)
      setExpiresAt(new Date(d.expires_at).getTime())
    } finally { setGen(false) }
  }

  async function copy() {
    if (!code) return
    await navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="max-w-xl mx-auto p-6 space-y-6">
      <div>
        <h1 className="text-lg font-semibold">蝦皮連接器（擷取階段）</h1>
        <p className="text-sm text-muted-foreground mt-1">
          會讀取聊天室對話清單（每個對話的最後一則），顯示在下方。目前還不會自動回覆。
        </p>
      </div>

      <div className="rounded-lg border p-4 space-y-3">
        <div className="text-sm font-medium">1. 安裝擴充套件</div>
        <p className="text-sm text-muted-foreground">在 Edge/Chrome 開「擴充功能」→「載入未封裝項目」，選擇專案裡的 <code>shopee-connector/</code> 資料夾。</p>
      </div>

      <div className="rounded-lg border p-4 space-y-3">
        <div className="text-sm font-medium">2. 產生配對碼</div>
        {code ? (
          <div className="flex items-center gap-2">
            <span className="text-2xl font-mono tracking-wider">{code}</span>
            <button onClick={copy} className="p-1.5 rounded hover:bg-accent" title="複製">
              {copied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
            </button>
            <span className="text-xs text-muted-foreground">{left}s 後失效</span>
          </div>
        ) : (
          <button onClick={generate} disabled={gen} className="px-3 py-1.5 text-sm rounded-md bg-primary text-primary-foreground disabled:opacity-50">
            {gen ? '產生中…' : '產生配對碼'}
          </button>
        )}
        {err && <p className="text-sm text-red-600">{err}</p>}
        <p className="text-sm text-muted-foreground">把這個系統網址與配對碼貼到擴充套件的設定頁完成配對。</p>
      </div>

      <div className="rounded-lg border p-4 space-y-3">
        <div className="text-sm font-medium">3. 擷取樣本</div>
        <p className="text-sm text-muted-foreground">
          在這個瀏覽器打開蝦皮賣家中心的聊天室頁面，點開一兩個對話，再按擴充套件圖示裡的「匯出樣本」。
        </p>
      </div>

      <div className="rounded-lg border p-4 space-y-3">
        <div className="text-sm font-medium">已抓到的對話</div>
        {convs === null ? (
          <p className="text-sm text-muted-foreground">載入中…</p>
        ) : convs.length === 0 ? (
          <p className="text-sm text-muted-foreground">還沒有資料。打開聊天室頁面停留一下（連接器會自動抓），或按「匯出樣本」。</p>
        ) : (
          <div className="divide-y">
            {convs.map(c => (
              <div key={c.id} className="py-2 text-sm">
                <div className="flex justify-between">
                  <span className="font-medium">{c.name || c.fromId}</span>
                  <span className="text-xs text-muted-foreground">{c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleString() : ''}</span>
                </div>
                <div className="text-muted-foreground truncate">{c.lastText || '（無文字內容）'}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
