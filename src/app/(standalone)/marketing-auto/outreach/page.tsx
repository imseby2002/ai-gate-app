'use client'

// 社群開發每日目標清單：每天從名單挑幾家有 LINE／FB／IG 的店家，由使用者自己開啟、加好友、傳訊，系統只帶入文案與記錄進度
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowLeft, Copy, ExternalLink, Loader2, Monitor, Send, Sparkles, Target } from 'lucide-react'
import { OUTREACH_QUOTA_OPTIONS, OUTREACH_DEFAULT_QUOTA, type OutreachStatus } from '@/lib/marketing/outreach-shared'

type Item = {
  id: string; org_id: string; channel: string; url: string; status: OutreachStatus; message?: string | null
  org?: { name?: string; address?: string; raw?: { rating?: number; rawCategory?: string } } | null
}
type Stats = { added: number; accepted: number; replied: number; acceptRate: number }
type Account = { id: string; platform: string; account_name: string; adspower_profile_id?: string | null }

const STEP_STATUSES: OutreachStatus[] = ['added', 'accepted', 'messaged', 'replied', 'skipped']
const CHANNEL_STYLE: Record<string, string> = {
  line: 'bg-green-100 text-green-700', facebook: 'bg-blue-100 text-blue-700', instagram: 'bg-pink-100 text-pink-700',
}

const IS_MOBILE = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
const FB_RESERVED = new Set(['pages', 'groups', 'people', 'profile.php', 'p', 'events', 'watch', 'share', 'story.php', 'permalink.php'])

/**
 * 對方聊天視窗網址：
 * - Facebook 粉專 → m.me/<粉專名稱>?text=（Meta 官方文件：m.me 連結可用 text 參數帶入訊息）
 * - LINE 官方帳號 → line.me/R/oaMessage/<ID>/?<訊息>（LINE 官方文件：只支援手機版 LINE，電腦版不支援）
 * - 其他（IG、個人帳號、短網址）→ 開原頁面，訊息已複製可直接貼上
 */
function chatUrl(channel: string, url: string, text: string): { url: string; prefilled: boolean } {
  try {
    const u = new URL(url)
    if (channel === 'facebook') {
      const seg = u.pathname.split('/').filter(Boolean)[0]
      if (seg && !FB_RESERVED.has(seg.toLowerCase())) return { url: `https://m.me/${encodeURIComponent(seg)}?text=${encodeURIComponent(text)}`, prefilled: true }
    }
    if (channel === 'line' && IS_MOBILE) {
      const m = u.pathname.match(/\/(?:R\/)?ti\/p\/([^/?#]+)/)
      const id = m ? decodeURIComponent(m[1]) : ''
      if (id.startsWith('@')) return { url: `https://line.me/R/oaMessage/${encodeURIComponent(id)}/?${encodeURIComponent(text)}`, prefilled: true }
    }
  } catch { /* 網址格式不正確時開原網址 */ }
  return { url, prefilled: false }
}

function localDate() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function readLs(key: string) {
  try { return localStorage.getItem(key) ?? '' } catch { return '' }
}
function writeLs(key: string, v: string) {
  try { localStorage.setItem(key, v) } catch { /* 無痕模式等情況忽略 */ }
}

export default function OutreachPage() {
  const t = useTranslations('Outreach')
  const locale = useLocale()
  const [quota, setQuota] = useState<number>(OUTREACH_DEFAULT_QUOTA)
  const [offer, setOffer] = useState('')
  const [items, setItems] = useState<Item[]>([])
  const [stats, setStats] = useState<Stats | null>(null)
  const [remaining, setRemaining] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [notice, setNotice] = useState<Record<string, { text: string; error?: boolean }>>({})
  const offerRef = useRef<HTMLTextAreaElement>(null)
  const [variants, setVariants] = useState<Record<string, string[]>>({})
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [accounts, setAccounts] = useState<Account[]>([])
  const [accountId, setAccountId] = useState('')

  useEffect(() => {
    setOffer(readLs('outreach.offer'))
    const q = Number(readLs('outreach.quota'))
    if ((OUTREACH_QUOTA_OPTIONS as readonly number[]).includes(q)) setQuota(q)
    setAccountId(readLs('outreach.account'))
    fetch('/api/marketing/social-matrix/accounts').then(r => (r.ok ? r.json() : null)).then(d => {
      if (d?.accounts) setAccounts((d.accounts as Account[]).filter(a => a.adspower_profile_id))
    }).catch(() => {})
  }, [])

  const load = useCallback(async (q: number, silent = false) => {
    if (!silent) setLoading(true)
    setError('')
    const r = await fetch(`/api/marketing/leads/outreach?date=${localDate()}&quota=${q}`).catch(() => null)
    const d = r ? await r.json().catch(() => ({ error: t('errServer') })) : { error: t('errServer') }
    if (r?.ok) {
      setItems(d.items ?? [])
      setStats(d.stats ?? null)
      setRemaining(d.remainingPool ?? 0)
    } else setError(d.error ?? t('errServer'))
    setLoading(false)
  }, [t])

  useEffect(() => { load(quota) }, [load, quota])

  async function patch(id: string, body: { status?: OutreachStatus; message?: string }) {
    setItems(prev => prev.map(i => (i.id === id ? { ...i, ...body } : i)))
    await fetch('/api/marketing/leads/outreach', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...body }),
    }).catch(() => null)
    // 更新累計統計
    if (body.status) load(quota, true)
  }

  async function genMessage(it: Item): Promise<string | null> {
    setBusyId(it.id)
    setNotice(n => ({ ...n, [it.id]: { text: t('generating') } }))
    try {
      const r = await fetch('/api/marketing/leads/outreach/message', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: it.id, offer, language: locale }),
      })
      const d = await r.json().catch(() => ({ error: t('errServer') }))
      if (!r.ok) {
        if (d.needsCompany) {
          offerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          offerRef.current?.focus()
        }
        throw new Error(d.error || t('errServer'))
      }
      setItems(prev => prev.map(i => (i.id === it.id ? { ...i, message: d.message } : i)))
      setVariants(v => ({ ...v, [it.id]: Array.isArray(d.variants) ? d.variants : [d.message] }))
      setPicked(v => ({ ...v, [it.id]: Array.isArray(d.picked) ? d.picked : [] }))
      setNotice(n => ({ ...n, [it.id]: { text: t('generated') } }))
      return d.message as string
    } catch (e) {
      setNotice(n => ({ ...n, [it.id]: { text: e instanceof Error ? e.message : String(e), error: true } }))
      return null
    } finally {
      setBusyId(null)
    }
  }

  // 加好友後一鍵：產生訊息（沒有才產生）→ 複製 → 開啟對方聊天視窗（能帶入文字的平台會直接帶入）→ 標記已傳訊。送出仍由使用者自己按
  async function sendFlow(it: Item) {
    // 先同步開新視窗，避免等 AI 產生後被瀏覽器擋彈出視窗
    const win = window.open('about:blank', '_blank')
    if (win) win.opener = null
    const message = it.message?.trim() || await genMessage(it)
    if (!message) { win?.close(); return }
    let copied = true
    try { await navigator.clipboard.writeText(message) } catch { copied = false }
    const target = chatUrl(it.channel, it.url, message)
    if (win) win.location.href = target.url
    else window.open(target.url, '_blank')
    setNotice(n => ({ ...n, [it.id]: { text: target.prefilled ? t('sendPrefilled') : copied ? t('sendPaste') : t('copyFailed'), error: !target.prefilled && !copied } }))
    patch(it.id, { status: 'messaged' })
  }

  async function copyMessage(it: Item) {
    if (!it.message) return
    try {
      await navigator.clipboard.writeText(it.message)
      setNotice(n => ({ ...n, [it.id]: { text: t('copied') } }))
    } catch {
      setNotice(n => ({ ...n, [it.id]: { text: t('copyFailed'), error: true } }))
    }
  }

  function openLink(it: Item) {
    window.open(it.url, '_blank', 'noopener')
    if (it.status === 'todo') patch(it.id, { status: 'opened' })
  }

  async function openInAdsPower(it: Item) {
    setBusyId(it.id)
    try {
      const r = await fetch('/api/marketing/connector/tasks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'copilot_post', account_id: accountId, group_url: it.url,
          group_name: it.org?.name ?? '', text: it.message?.trim() || it.org?.name || ' ',
        }),
      })
      const d = await r.json().catch(() => ({ error: t('errServer') }))
      setNotice(n => ({ ...n, [it.id]: r.ok ? { text: t('taskSent') } : { text: d.error ?? t('errServer'), error: true } }))
      if (r.ok && it.status === 'todo') patch(it.id, { status: 'opened' })
    } finally {
      setBusyId(null)
    }
  }

  const doneToday = items.filter(i => !['todo', 'opened'].includes(i.status)).length

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="max-w-5xl mx-auto px-4 py-6 space-y-5">
        <div className="flex items-center gap-3">
          <a href="/marketing-auto/leads" className="p-2 rounded-lg hover:bg-gray-100 text-gray-500"><ArrowLeft className="h-4 w-4" /></a>
          <Target className="h-5 w-5 text-emerald-600" />
          <div>
            <h1 className="font-bold text-lg text-gray-900">{t('title')}</h1>
            <p className="text-xs text-gray-500">{t('desc')}</p>
          </div>
        </div>

        <div className="bg-white rounded-2xl border p-5 space-y-4">
          <p className="text-[11px] text-gray-500">
            {t('companyHint')} <a href="/mkt?tab=brand" className="text-blue-600 underline">{t('companyLink')}</a>
          </p>
          <label className="block text-xs font-semibold text-gray-700">
            {t('offer')}
            <textarea ref={offerRef} rows={2} value={offer} placeholder={t('offerPh')}
              onChange={e => { setOffer(e.target.value); writeLs('outreach.offer', e.target.value) }}
              className="mt-1 w-full px-3 py-2 rounded-xl border text-sm outline-none focus:border-emerald-400" />
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-xs font-semibold text-gray-700">
              {t('quota')}
              <select value={quota} onChange={e => { setQuota(Number(e.target.value)); writeLs('outreach.quota', e.target.value) }}
                className="mt-1 w-full px-3 py-2 rounded-xl border text-sm bg-white">
                {OUTREACH_QUOTA_OPTIONS.map(n => <option key={n} value={n}>{t('quotaOption', { n })}</option>)}
              </select>
            </label>
            <label className="block text-xs font-semibold text-gray-700">
              {t('account')}
              <select value={accountId} onChange={e => { setAccountId(e.target.value); writeLs('outreach.account', e.target.value) }}
                className="mt-1 w-full px-3 py-2 rounded-xl border text-sm bg-white">
                <option value="">{t('accountNone')}</option>
                {accounts.map(a => <option key={a.id} value={a.id}>{a.account_name}（{a.platform}）</option>)}
              </select>
            </label>
          </div>
          <div className="text-[11px] text-gray-500 space-y-0.5">
            <p>{t('howTo')}</p>
            <p>{t('statusManual')}</p>
            <p className="text-amber-600">{t('rule')}</p>
          </div>
        </div>

        {stats && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              [t('statToday'), `${doneToday} / ${items.length}`],
              [t('statAdded'), stats.added],
              [t('statAcceptRate'), `${stats.acceptRate}%`],
              [t('statReplied'), stats.replied],
            ].map(([label, v]) => (
              <div key={String(label)} className="bg-white rounded-2xl border p-3">
                <p className="text-[11px] text-gray-500">{label}</p>
                <p className="text-lg font-bold text-gray-900">{v}</p>
              </div>
            ))}
          </div>
        )}

        {error && <p className="text-sm text-red-600">{error}</p>}
        {loading ? (
          <p className="text-sm text-gray-500 flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{t('loading')}</p>
        ) : items.length === 0 ? (
          <div className="bg-white rounded-2xl border p-6 text-sm text-gray-500">
            {t('empty')} <a href="/marketing-auto/leads" className="text-blue-600 underline">{t('goLeads')}</a>
          </div>
        ) : (
          <div className="space-y-3">
            {items.map(it => (
              <div key={it.id} className={`bg-white rounded-2xl border p-4 space-y-3 ${it.status === 'skipped' ? 'opacity-60' : ''}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${CHANNEL_STYLE[it.channel] ?? 'bg-gray-100 text-gray-600'}`}>
                    {it.channel === 'line' ? 'LINE' : it.channel === 'facebook' ? 'Facebook' : 'Instagram'}
                  </span>
                  <span className="font-semibold text-gray-900">{it.org?.name}</span>
                  {it.org?.raw?.rating ? <span className="text-xs text-amber-600">★ {it.org.raw.rating}</span> : null}
                  <span className="ml-auto text-xs font-semibold text-gray-500">{t(`status.${it.status}`)}</span>
                </div>
                {it.org?.address && <p className="text-xs text-gray-500">{it.org.address}</p>}

                <div className="flex flex-wrap gap-2">
                  <button onClick={() => openLink(it)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold hover:bg-gray-50">
                    <ExternalLink className="h-3.5 w-3.5" />{t('open')}
                  </button>
                  <button onClick={() => sendFlow(it)} disabled={busyId === it.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-50">
                    <Send className="h-3.5 w-3.5" />{t('sendFlow')}
                  </button>
                  {accountId && (
                    <button onClick={() => openInAdsPower(it)} disabled={busyId === it.id}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold hover:bg-gray-50 disabled:opacity-50">
                      <Monitor className="h-3.5 w-3.5" />{t('openAdsPower')}
                    </button>
                  )}
                  <button onClick={() => genMessage(it)} disabled={busyId === it.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold disabled:opacity-50">
                    {busyId === it.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}{t('genMessage')}
                  </button>
                  {it.message && (
                    <button onClick={() => copyMessage(it)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold hover:bg-gray-50">
                      <Copy className="h-3.5 w-3.5" />{t('copy')}
                    </button>
                  )}
                  {notice[it.id] && <span className={`text-xs self-center ${notice[it.id].error ? 'text-red-600' : 'text-emerald-700'}`}>{notice[it.id].text}</span>}
                </div>

                {(picked[it.id]?.length ?? 0) > 0 && (
                  <p className="text-[11px] text-gray-500">{t('pickedProducts', { names: picked[it.id].join('、') })}</p>
                )}
                {(variants[it.id]?.length ?? 0) > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-gray-500">{t('pickVariant')}</span>
                    {variants[it.id].map((v, i) => (
                      <button key={i} onClick={() => patch(it.id, { message: v })}
                        className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border ${it.message === v ? 'bg-emerald-600 text-white border-emerald-600' : 'text-gray-600 hover:bg-gray-50'}`}>
                        {t(`variant${i + 1}`)}
                      </button>
                    ))}
                  </div>
                )}
                {it.message != null && (
                  <textarea rows={3} defaultValue={it.message ?? ''} key={it.message ?? ''}
                    onBlur={e => { if (e.target.value !== it.message) patch(it.id, { message: e.target.value }) }}
                    className="w-full px-3 py-2 rounded-xl border text-sm outline-none focus:border-emerald-400" />
                )}

                <div className="flex flex-wrap gap-1.5">
                  {STEP_STATUSES.map(s => (
                    <button key={s} onClick={() => patch(it.id, { status: s })}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border ${it.status === s ? 'bg-emerald-600 text-white border-emerald-600' : 'text-gray-600 hover:bg-gray-50'}`}>
                      {t(`status.${s}`)}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
        {!loading && <p className="text-xs text-gray-400">{t('poolLeft', { n: remaining })}</p>}
      </div>
    </div>
  )
}
