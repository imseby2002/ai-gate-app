'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { ArrowLeft, Loader2, RefreshCw, Search } from 'lucide-react'

interface Txn {
  account_no: string; entry_no: string; txn_at: string | null; value_date: string | null
  debit: number; credit: number; balance: number | null; description: string | null; transaction_code: string | null
  counter_account: string | null; counter_owner: string | null; counter_bank: string | null
}
interface Bill {
  request_id: string; transaction_code: string | null; request_type: string | null; amount: number; status: string | null
  creditor_name: string | null; customer_code: string | null; category_id: string | null; maker: string | null; checkers: string[] | null
  make_time: string | null; approval_time: string | null
}
interface Data { from: string; to: string; txns: Txn[]; bills: Bill[]; sync: { account_no: string; synced_from: string; synced_to: string; last_sync_at: string }[] }

const vnToday = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
const fmt = (n: number) => Math.round(n).toLocaleString('vi-VN')
const fmtTime = (s: string | null) => (s ? new Date(s).toLocaleString('zh-TW', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false }) : '—')
const maskAcct = (a: string) => (a.length > 6 ? `${a.slice(0, 2)}***${a.slice(-3)}` : a)

export default function BankPage() {
  const [from, setFrom] = useState(() => `${vnToday().slice(0, 8)}01`)
  const [to, setTo] = useState(vnToday)
  const [data, setData] = useState<Data | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [tab, setTab] = useState<'daily' | 'txns' | 'bills'>('daily')
  const [flow, setFlow] = useState<'all' | 'in' | 'out'>('all')
  const [q, setQ] = useState('')

  const load = useCallback(async () => {
    setLoading(true); setError('')
    try {
      const r = await fetch(`/api/finance/bank?from=${from}&to=${to}`)
      const j = await r.json()
      if (!r.ok) throw new Error(r.status === 403 ? '沒有出納單位的權限' : j.error || `錯誤 ${r.status}`)
      setData(j)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setLoading(false) }
  }, [from, to])
  useEffect(() => { load() }, [load])

  const totals = useMemo(() => {
    const t = { credit: 0, debit: 0, nIn: 0, nOut: 0 }
    for (const x of data?.txns ?? []) { t.credit += Number(x.credit); t.debit += Number(x.debit); if (Number(x.credit) > 0) t.nIn++; if (Number(x.debit) > 0) t.nOut++ }
    return t
  }, [data])

  const daily = useMemo(() => {
    const m = new Map<string, { credit: number; debit: number; n: number; close: number | null; closeAt: string }>()
    for (const x of data?.txns ?? []) {
      const d = x.value_date ?? '—'
      const v = m.get(d) ?? { credit: 0, debit: 0, n: 0, close: null, closeAt: '' }
      v.credit += Number(x.credit); v.debit += Number(x.debit); v.n++
      const at = `${x.txn_at ?? ''}|${x.entry_no.padStart(20, '0')}`
      if (at > v.closeAt) { v.closeAt = at; v.close = x.balance == null ? null : Number(x.balance) }
      m.set(d, v)
    }
    return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0]))
  }, [data])

  const txns = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return (data?.txns ?? []).filter(x =>
      (flow === 'all' || (flow === 'in' ? Number(x.credit) > 0 : Number(x.debit) > 0)) &&
      (!kw || [x.description, x.counter_owner, x.counter_bank, x.counter_account, x.transaction_code].some(v => (v ?? '').toLowerCase().includes(kw))))
  }, [data, flow, q])

  const billGroups = useMemo(() => {
    const m = new Map<string, { amount: number; n: number }>()
    for (const b of data?.bills ?? []) {
      if (b.status !== 'SUCCESS') continue
      const k = b.creditor_name ?? '—'
      const v = m.get(k) ?? { amount: 0, n: 0 }
      v.amount += Number(b.amount); v.n++
      m.set(k, v)
    }
    return [...m.entries()].sort((a, b) => b[1].amount - a[1].amount)
  }, [data])

  const tabBtn = (k: typeof tab, label: string) => (
    <button onClick={() => setTab(k)} className={`h-8 px-3 rounded text-sm ${tab === k ? 'bg-gray-900 text-white' : 'border border-gray-200 text-gray-700'}`}>{label}</button>
  )

  return (
    <div className="max-w-6xl mx-auto p-4 space-y-4">
      <div className="flex items-center gap-3">
        <Link href="/finance" className="text-gray-500 hover:text-gray-800"><ArrowLeft className="h-5 w-5" /></Link>
        <h1 className="text-lg font-semibold">銀行收支（TPBank）</h1>
      </div>
      <p className="text-xs text-gray-500">
        由 FABI 連接器在你已登入的 TPBank Biz 分頁內唯讀同步（打開網銀時自動同步，之後每小時一次）。
        {data?.sync?.map(s => <span key={s.account_no} className="ml-2">帳號 {maskAcct(s.account_no)}：已同步 {s.synced_from}～{s.synced_to}，上次 {fmtTime(s.last_sync_at)}</span>)}
        {data && !data.sync.length && <span className="ml-2 text-amber-600">尚未同步：請更新連接器到最新版，在這個瀏覽器登入 biz.tpb.vn 並點開一次交易列表。</span>}
      </p>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-8 rounded border border-gray-200 px-2" />
        <span>～</span>
        <input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-8 rounded border border-gray-200 px-2" />
        <button onClick={load} className="h-8 px-3 rounded border border-gray-200 flex items-center gap-1"><RefreshCw className="h-4 w-4" />重新整理</button>
        {loading && <Loader2 className="h-4 w-4 animate-spin text-gray-400" />}
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="rounded border p-3"><div className="text-xs text-gray-500">收入（{totals.nIn} 筆）</div><div className="text-lg font-semibold text-emerald-700">{fmt(totals.credit)}</div></div>
            <div className="rounded border p-3"><div className="text-xs text-gray-500">支出（{totals.nOut} 筆）</div><div className="text-lg font-semibold text-red-600">{fmt(totals.debit)}</div></div>
            <div className="rounded border p-3"><div className="text-xs text-gray-500">淨額</div><div className="text-lg font-semibold">{fmt(totals.credit - totals.debit)}</div></div>
            <div className="rounded border p-3"><div className="text-xs text-gray-500">繳費（水電等，成功）</div><div className="text-lg font-semibold">{fmt(billGroups.reduce((a, [, v]) => a + v.amount, 0))}</div></div>
          </div>

          <div className="flex gap-2">{tabBtn('daily', '每日收支')}{tabBtn('txns', `交易明細（${data.txns.length}）`)}{tabBtn('bills', `繳費紀錄（${data.bills.length}）`)}</div>

          {tab === 'daily' && (
            <table className="w-full text-sm">
              <thead><tr className="text-left text-gray-500 border-b"><th className="py-2">日期</th><th className="text-right">收入</th><th className="text-right">支出</th><th className="text-right">淨額</th><th className="text-right">筆數</th><th className="text-right">日終餘額</th></tr></thead>
              <tbody>
                {daily.map(([d, v]) => (
                  <tr key={d} className="border-b last:border-0">
                    <td className="py-1.5">{d}</td><td className="text-right text-emerald-700">{fmt(v.credit)}</td><td className="text-right text-red-600">{fmt(v.debit)}</td>
                    <td className="text-right">{fmt(v.credit - v.debit)}</td><td className="text-right">{v.n}</td><td className="text-right text-gray-500">{v.close == null ? '—' : fmt(v.close)}</td>
                  </tr>
                ))}
                {!daily.length && <tr><td colSpan={6} className="py-6 text-center text-gray-400">這段期間沒有資料</td></tr>}
              </tbody>
            </table>
          )}

          {tab === 'txns' && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <select value={flow} onChange={e => setFlow(e.target.value as typeof flow)} className="h-8 rounded border border-gray-200 px-2">
                  <option value="all">全部</option><option value="in">只看收入</option><option value="out">只看支出</option>
                </select>
                <div className="relative"><Search className="h-4 w-4 absolute left-2 top-2 text-gray-400" />
                  <input value={q} onChange={e => setQ(e.target.value)} placeholder="摘要、對方戶名、銀行、帳號" className="h-8 w-64 rounded border border-gray-200 pl-7 pr-2" /></div>
                <span className="text-xs text-gray-500">{txns.length} 筆</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-gray-500 border-b"><th className="py-2 whitespace-nowrap">時間</th><th className="text-right">收入</th><th className="text-right">支出</th><th className="text-right">餘額</th><th>摘要</th><th>對方</th></tr></thead>
                  <tbody>
                    {txns.slice(0, 1000).map(x => (
                      <tr key={`${x.account_no}-${x.entry_no}`} className="border-b last:border-0 align-top">
                        <td className="py-1.5 whitespace-nowrap">{fmtTime(x.txn_at)}</td>
                        <td className="text-right text-emerald-700">{Number(x.credit) ? fmt(Number(x.credit)) : ''}</td>
                        <td className="text-right text-red-600">{Number(x.debit) ? fmt(Number(x.debit)) : ''}</td>
                        <td className="text-right text-gray-500">{x.balance == null ? '' : fmt(Number(x.balance))}</td>
                        <td className="max-w-xs break-words">{x.description}</td>
                        <td className="text-xs text-gray-600">{x.counter_owner}{x.counter_bank ? <div className="text-gray-400">{x.counter_bank}</div> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {txns.length > 1000 && <p className="text-xs text-gray-400 py-2">只顯示前 1000 筆，請縮小日期或用關鍵字篩選</p>}
              </div>
            </div>
          )}

          {tab === 'bills' && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                {billGroups.map(([k, v]) => <div key={k} className="rounded border px-3 py-2 text-sm"><div className="text-xs text-gray-500">{k}（{v.n} 筆）</div><div className="font-semibold">{fmt(v.amount)}</div></div>)}
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-gray-500 border-b"><th className="py-2">建立時間</th><th>收款單位</th><th>客戶編號</th><th className="text-right">金額</th><th>狀態</th><th>建立／核准</th><th>核准時間</th></tr></thead>
                  <tbody>
                    {data.bills.map(b => (
                      <tr key={b.request_id} className="border-b last:border-0">
                        <td className="py-1.5 whitespace-nowrap">{fmtTime(b.make_time)}</td><td>{b.creditor_name}</td><td>{b.customer_code}</td>
                        <td className="text-right">{fmt(Number(b.amount))}</td>
                        <td className={b.status === 'SUCCESS' ? 'text-emerald-700' : 'text-amber-600'}>{b.status}</td>
                        <td className="text-xs text-gray-600">{b.maker}{b.checkers?.length ? ` → ${b.checkers.join('、')}` : ''}</td>
                        <td className="whitespace-nowrap text-gray-500">{fmtTime(b.approval_time)}</td>
                      </tr>
                    ))}
                    {!data.bills.length && <tr><td colSpan={7} className="py-6 text-center text-gray-400">這段期間沒有繳費紀錄</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
