'use client'

// 會議 AI 整理：總結、重點、決議、待辦、未決問題、各議題（可選輸出語言：中文／越南文／英文）
import { useCallback, useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import { Loader2, Sparkles, RefreshCw, X, Copy, Check, FileText, Share2, Link2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { MeetingSummary as Summary, SummaryLang } from '@/app/api/meeting/summary/route'
import { buildDocx, type DocBlock } from '@/lib/docx/simple'

interface State { summary: Summary | null; at: string | null; lines: number; total: number }

const L = {
  'zh-TW': {
    share: '分享連結', shareHint: '產生連結後，任何拿到連結的人不用登入就能看這份 AI 整理（不含逐字稿）。', days: '有效期', d1: '1 天', d7: '7 天', d30: '30 天', d0: '不限期', create: '產生連結', linkCopied: '已複製連結', revoke: '停用', revoked: '已停用', expired: '已過期', views: '次瀏覽', expires: '到期', never: '不限期', langOf: '語言',
    name: '中文', title: 'AI 會議整理', overview: '總結', key: '重點', decisions: '決議', actions: '待辦', task: '事項', owner: '負責人', due: '期限',
    open: '待確認問題', topics: '各議題', sentences: '句', doneAt: '整理於', newer: (n: number) => `之後又多了 ${n} 句`, copy: '複製', word: '匯出 Word',
    regen: '重新整理', start: '開始整理', close: '關閉', busy: 'AI 正在整理整場逐字稿，長會議約需 1～2 分鐘…', empty: '這場會議還沒有逐字稿。',
    note: '由 AI 依語音辨識逐字稿整理，可能有誤；重要數字請對照逐字稿。', meetingAt: '會議時間', madeAt: '整理時間', lines: (n: number) => `（${n} 句逐字稿）`,
    file: 'AI會議整理', fail: 'AI 整理失敗', loadFail: '讀取失敗', sep: '：', locale: 'zh-TW',
  },
  vi: {
    share: 'Liên kết chia sẻ', shareHint: 'Bất kỳ ai có liên kết đều xem được bản tóm tắt AI này mà không cần đăng nhập (không gồm biên bản).', days: 'Hiệu lực', d1: '1 ngày', d7: '7 ngày', d30: '30 ngày', d0: 'Không giới hạn', create: 'Tạo liên kết', linkCopied: 'Đã sao chép liên kết', revoke: 'Vô hiệu', revoked: 'Đã vô hiệu', expired: 'Đã hết hạn', views: 'lượt xem', expires: 'Hết hạn', never: 'Không giới hạn', langOf: 'Ngôn ngữ',
    name: 'Tiếng Việt', title: 'Tóm tắt cuộc họp bằng AI', overview: 'Tổng quan', key: 'Điểm chính', decisions: 'Quyết định', actions: 'Việc cần làm', task: 'Công việc', owner: 'Người phụ trách', due: 'Hạn',
    open: 'Vấn đề cần xác nhận', topics: 'Các chủ đề', sentences: 'câu', doneAt: 'Tóm tắt lúc', newer: (n: number) => `Có thêm ${n} câu mới`, copy: 'Sao chép', word: 'Xuất Word',
    regen: 'Tóm tắt lại', start: 'Bắt đầu tóm tắt', close: 'Đóng', busy: 'AI đang tóm tắt toàn bộ biên bản, cuộc họp dài cần khoảng 1–2 phút…', empty: 'Cuộc họp này chưa có biên bản.',
    note: 'Do AI tóm tắt từ biên bản nhận dạng giọng nói, có thể có sai sót; vui lòng đối chiếu các con số quan trọng với biên bản.', meetingAt: 'Thời gian họp', madeAt: 'Thời gian tóm tắt', lines: (n: number) => ` (${n} câu biên bản)`,
    file: 'TomTatCuocHop_AI', fail: 'AI tóm tắt thất bại', loadFail: 'Không tải được', sep: ': ', locale: 'vi-VN',
  },
  en: {
    share: 'Share link', shareHint: 'Anyone with the link can view this AI summary without signing in (transcript not included).', days: 'Valid for', d1: '1 day', d7: '7 days', d30: '30 days', d0: 'No expiry', create: 'Create link', linkCopied: 'Link copied', revoke: 'Disable', revoked: 'Disabled', expired: 'Expired', views: 'views', expires: 'Expires', never: 'No expiry', langOf: 'Language',
    name: 'English', title: 'AI Meeting Summary', overview: 'Overview', key: 'Key points', decisions: 'Decisions', actions: 'Action items', task: 'Task', owner: 'Owner', due: 'Due',
    open: 'Open questions', topics: 'Topics', sentences: 'lines', doneAt: 'Summarized', newer: (n: number) => `${n} new lines since`, copy: 'Copy', word: 'Export Word',
    regen: 'Regenerate', start: 'Summarize', close: 'Close', busy: 'AI is summarizing the full transcript; long meetings take about 1–2 minutes…', empty: 'This meeting has no transcript yet.',
    note: 'Summarized by AI from a speech-recognition transcript and may contain errors; check important figures against the transcript.', meetingAt: 'Meeting time', madeAt: 'Summarized at', lines: (n: number) => ` (${n} transcript lines)`,
    file: 'AI_Meeting_Summary', fail: 'AI summary failed', loadFail: 'Failed to load', sep: ': ', locale: 'en-US',
  },
} as const
type Labels = (typeof L)[SummaryLang]

const fmtDT = (iso: string, t: Labels) => new Date(iso).toLocaleString(t.locale, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

function toText(s: Summary, title: string, t: Labels) {
  const sec = (h: string, items: string[]) => (items.length ? `【${h}】\n${items.map(i => `・${i}`).join('\n')}\n` : '')
  return [
    `${title}｜${t.title}`,
    s.overview ? `【${t.overview}】\n${s.overview}\n` : '',
    sec(t.key, s.key_points),
    sec(t.decisions, s.decisions),
    s.action_items.length ? `【${t.actions}】\n${s.action_items.map(a => `・${a.task}${a.owner ? `（${t.owner}${t.sep}${a.owner}）` : ''}${a.due ? `（${t.due}${t.sep}${a.due}）` : ''}`).join('\n')}\n` : '',
    sec(t.open, s.open_questions),
    s.topics.length ? `【${t.topics}】\n${s.topics.map(x => `・${x.title}${t.sep}${x.summary}`).join('\n')}\n` : '',
  ].filter(Boolean).join('\n')
}

function exportWord(s: Summary, title: string, meetingAt: string | undefined, at: string | null, lines: number, t: Labels) {
  const b: DocBlock[] = [{ kind: 'title', text: `${title}｜${t.title}` }]
  b.push({ kind: 'para', muted: true, text: [meetingAt ? `${t.meetingAt}${t.sep}${fmtDT(meetingAt, t)}` : '', at ? `${t.madeAt}${t.sep}${fmtDT(at, t)}${t.lines(lines)}` : ''].filter(Boolean).join('　') })
  const list = (h: string, items: string[]) => { if (items.length) { b.push({ kind: 'heading', text: h }); items.forEach(x => b.push({ kind: 'bullet', text: x })) } }
  if (s.overview) b.push({ kind: 'heading', text: t.overview }, { kind: 'para', text: s.overview })
  list(t.key, s.key_points)
  list(t.decisions, s.decisions)
  if (s.action_items.length) {
    b.push({ kind: 'heading', text: t.actions }, { kind: 'table', head: [t.task, t.owner, t.due], rows: s.action_items.map(a => [a.task, a.owner || '—', a.due || '—']), widths: [5600, 1700, 1700] })
  }
  list(t.open, s.open_questions)
  if (s.topics.length) { b.push({ kind: 'heading', text: t.topics }); s.topics.forEach(x => b.push({ kind: 'bullet', text: x.summary ? `${x.title}${t.sep}${x.summary}` : x.title })) }
  b.push({ kind: 'para', muted: true, text: t.note })
  const url = URL.createObjectURL(buildDocx(b))
  const a = document.createElement('a')
  a.href = url
  a.download = `${title.replace(/[\\/:*?"<>|]/g, '_')}_${t.file}.docx`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const toLang = (l: string): SummaryLang => (l.startsWith('vi') ? 'vi' : l.startsWith('en') ? 'en' : 'zh-TW')

export function MeetingSummary({ meetingId, title, meetingAt, liveLines, onClose }: { meetingId: string; title: string; meetingAt?: string; liveLines: number; onClose: () => void }) {
  const locale = useLocale()
  const [lang, setLang] = useState<SummaryLang>(toLang(locale))
  const [st, setSt] = useState<(State & { lang: SummaryLang }) | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [copied, setCopied] = useState(false)
  const [canShare, setCanShare] = useState(false)
  const [showShare, setShowShare] = useState(false)
  const t = L[lang]

  useEffect(() => {
    let alive = true
    fetch(`/api/meeting/summary/share?meetingId=${meetingId}`).then(r => r.json()).then(j => { if (alive) setCanShare(!!j.canShare) }).catch(() => {})
    return () => { alive = false }
  }, [meetingId])

  const generate = useCallback(async (lg: SummaryLang) => {
    setBusy(true); setErr('')
    try {
      const r = await fetch('/api/meeting/summary', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ meetingId, lang: lg }) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { setErr(j.error || L[lg].fail); return }
      setSt({ ...j, lang: lg })
    } catch { setErr(L[lg].fail) } finally { setBusy(false) }
  }, [meetingId])

  useEffect(() => {
    let alive = true
    fetch(`/api/meeting/summary?meetingId=${meetingId}&lang=${lang}`)
      .then(r => r.json())
      .then(j => {
        if (!alive) return
        setSt({ ...j, lang })
        if (!j.summary && j.total > 0) generate(lang)
      })
      .catch(() => { if (alive) setErr(L[lang].loadFail) })
    return () => { alive = false }
  }, [meetingId, lang, generate])

  const cur = st?.lang === lang ? st : null
  const s = cur?.summary
  const newer = Math.max(liveLines, cur?.total ?? 0) - (cur?.lines ?? 0)
  return (
    <div className="rounded-lg border border-blue-200 bg-blue-50/40 dark:border-blue-900 dark:bg-blue-950/20 p-3 space-y-3 max-h-[60vh] overflow-y-auto">
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles className="h-4 w-4 text-blue-600 dark:text-blue-400" />
        <span className="font-semibold text-sm">{t.title}</span>
        <div className="flex rounded border overflow-hidden text-xs">
          {(Object.keys(L) as SummaryLang[]).map(k => (
            <button key={k} type="button" disabled={busy} onClick={() => setLang(k)}
              className={`h-6 px-2 ${lang === k ? 'bg-blue-600 text-white' : 'bg-background'} disabled:opacity-60`}>{L[k].name}</button>
          ))}
        </div>
        {cur?.at && <span className="text-xs text-muted-foreground">{t.doneAt} {fmtDT(cur.at, t)}・{cur.lines} {t.sentences}</span>}
        {s && newer > 0 && !busy && <span className="text-xs text-amber-600">{t.newer(newer)}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {s && (
            <>
              <Button size="sm" variant="outline" className="h-7 gap-1" onClick={() => { navigator.clipboard.writeText(toText(s, title, t)); setCopied(true); setTimeout(() => setCopied(false), 1500) }}>
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{t.copy}
              </Button>
              {canShare && (
                <Button size="sm" variant={showShare ? 'default' : 'outline'} className="h-7 gap-1" onClick={() => setShowShare(v => !v)}>
                  <Share2 className="h-3.5 w-3.5" />{t.share}
                </Button>
              )}
              <Button size="sm" variant="outline" className="h-7 gap-1" onClick={() => exportWord(s, title, meetingAt, cur?.at ?? null, cur?.lines ?? 0, t)}>
                <FileText className="h-3.5 w-3.5" />{t.word}
              </Button>
            </>
          )}
          <Button size="sm" variant="outline" className="h-7 gap-1" onClick={() => generate(lang)} disabled={busy || (cur?.total ?? 0) + liveLines === 0}>
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />{s ? t.regen : t.start}
          </Button>
          <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={onClose} aria-label={t.close}><X className="h-4 w-4" /></Button>
        </div>
      </div>

      {showShare && canShare && s && <SharePanel meetingId={meetingId} lang={lang} t={t} />}
      {err && <p className="text-sm text-red-500">{err}</p>}
      {busy && <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{t.busy}</p>}
      {!busy && !s && !err && cur && cur.total === 0 && <p className="text-sm text-muted-foreground">{t.empty}</p>}

      {s && !busy && <SummaryBody s={s} t={t} />}
    </div>
  )
}

function List({ title: h, items }: { title: string; items: string[] }) {
  return items.length ? (
    <div>
      <h4 className="text-xs font-semibold text-muted-foreground mb-1">{h}</h4>
      <ul className="list-disc pl-5 space-y-0.5 text-sm">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </div>
  ) : null
}

function SummaryBody({ s, t }: { s: Summary; t: Labels }) {
  return (
    <div className="space-y-3">
      {s.overview && <p className="text-sm leading-relaxed">{s.overview}</p>}
      <List title={t.key} items={s.key_points} />
      <List title={t.decisions} items={s.decisions} />
      {s.action_items.length > 0 && (
        <div>
          <h4 className="text-xs font-semibold text-muted-foreground mb-1">{t.actions}</h4>
          <table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground"><tr><th className="text-left font-normal py-0.5">{t.task}</th><th className="text-left font-normal w-32">{t.owner}</th><th className="text-left font-normal w-28">{t.due}</th></tr></thead>
            <tbody>{s.action_items.map((a, i) => (
              <tr key={i} className="border-t align-top"><td className="py-1 pr-2">{a.task}</td><td className="py-1 pr-2">{a.owner || '—'}</td><td className="py-1">{a.due || '—'}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <List title={t.open} items={s.open_questions} />
      {s.topics.length > 0 && (
        <div>
          <h4 className="text-xs font-semibold text-muted-foreground mb-1">{t.topics}</h4>
          <div className="space-y-1.5">{s.topics.map((x, i) => (
            <div key={i} className="text-sm"><span className="font-medium">{x.title}</span>{x.summary && <span className="text-muted-foreground">{t.sep}{x.summary}</span>}</div>
          ))}</div>
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">{t.note}</p>
    </div>
  )
}

/** 分享頁（免登入）用：只顯示整理，可複製與匯出 Word */
export function SharedSummaryView({ summary, lang, title, meetingAt, at, lines }: { summary: Summary; lang: SummaryLang; title: string; meetingAt?: string; at: string | null; lines: number }) {
  const t = L[lang]
  const [copied, setCopied] = useState(false)
  return (
    <div className="rounded-xl border bg-background p-4 sm:p-6 space-y-4">
      <div className="flex flex-wrap items-start gap-2">
        <div className="flex-1 min-w-0">
          <h1 className="text-lg font-bold flex items-center gap-2"><Sparkles className="h-5 w-5 text-blue-600" />{title}</h1>
          <p className="text-xs text-muted-foreground mt-1">
            {t.title}{meetingAt ? `・${t.meetingAt}${t.sep}${fmtDT(meetingAt, t)}` : ''}{at ? `・${t.madeAt}${t.sep}${fmtDT(at, t)}` : ''}
          </p>
        </div>
        <Button size="sm" variant="outline" className="h-8 gap-1" onClick={() => { navigator.clipboard.writeText(toText(summary, title, t)); setCopied(true); setTimeout(() => setCopied(false), 1500) }}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{t.copy}
        </Button>
        <Button size="sm" variant="outline" className="h-8 gap-1" onClick={() => exportWord(summary, title, meetingAt, at, lines, t)}>
          <FileText className="h-3.5 w-3.5" />{t.word}
        </Button>
      </div>
      <SummaryBody s={summary} t={t} />
    </div>
  )
}

interface Share { id: string; lang: SummaryLang; created_at: string; expires_at: string | null; revoked_at: string | null; views: number }

function SharePanel({ meetingId, lang, t }: { meetingId: string; lang: SummaryLang; t: Labels }) {
  const [shares, setShares] = useState<Share[] | null>(null)
  const [days, setDays] = useState(7)
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState('')
  const [err, setErr] = useState('')
  const [copied, setCopied] = useState(false)

  const load = useCallback(async () => {
    const r = await fetch(`/api/meeting/summary/share?meetingId=${meetingId}`)
    const j = await r.json().catch(() => ({}))
    setShares(j.shares ?? [])
  }, [meetingId])
  useEffect(() => { load() }, [load])

  const copy = (u: string) => { navigator.clipboard.writeText(u); setCopied(true); setTimeout(() => setCopied(false), 1500) }
  const create = async () => {
    setBusy(true); setErr('')
    try {
      const r = await fetch('/api/meeting/summary/share', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ meetingId, lang, days }) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { setErr(j.error || 'error'); return }
      setLink(j.url); copy(j.url); load()
    } finally { setBusy(false) }
  }
  const revoke = async (id: string) => {
    await fetch('/api/meeting/summary/share', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ meetingId, id }) })
    load()
  }
  const status = (x: Share) => x.revoked_at ? t.revoked : x.expires_at && new Date(x.expires_at).getTime() < Date.now() ? t.expired : ''

  return (
    <div className="rounded-md border bg-background p-2.5 space-y-2 text-xs">
      <p className="text-muted-foreground">{t.shareHint}</p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1">{t.days}
          <select value={days} onChange={e => setDays(Number(e.target.value))} className="h-7 rounded border bg-background px-1">
            <option value={1}>{t.d1}</option><option value={7}>{t.d7}</option><option value={30}>{t.d30}</option><option value={0}>{t.d0}</option>
          </select>
        </label>
        <Button size="sm" className="h-7 gap-1 text-xs" onClick={create} disabled={busy}><Link2 className="h-3.5 w-3.5" />{t.create}（{L[lang].name}）</Button>
        {copied && <span className="text-emerald-600">{t.linkCopied}</span>}
      </div>
      {link && (
        <div className="flex items-center gap-2">
          <code className="flex-1 truncate rounded border bg-muted/40 px-2 py-1">{link}</code>
          <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" onClick={() => copy(link)}><Copy className="h-3.5 w-3.5" />{t.copy}</Button>
        </div>
      )}
      {err && <p className="text-red-500">{err}</p>}
      {shares && shares.length > 0 && (
        <table className="w-full">
          <tbody>{shares.map(x => (
            <tr key={x.id} className="border-t">
              <td className="py-1">{fmtDT(x.created_at, t)}</td>
              <td>{L[x.lang]?.name ?? x.lang}</td>
              <td>{t.expires}{t.sep}{x.expires_at ? fmtDT(x.expires_at, t) : t.never}</td>
              <td>{x.views} {t.views}</td>
              <td className="text-right">{status(x) ? <span className="text-muted-foreground">{status(x)}</span> : <button onClick={() => revoke(x.id)} className="text-red-500 hover:underline">{t.revoke}</button>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  )
}
