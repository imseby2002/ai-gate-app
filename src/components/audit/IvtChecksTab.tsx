'use client'

import { Fragment, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Loader2, ChevronDown, ChevronRight } from 'lucide-react'
import type { LossItem, LossStore, TransferDoc } from '@/lib/ivt/checks'

interface Data {
  losses: { first_day: string | null; last_day: string | null; stores: LossStore[]; items: LossItem[] }
  transfers: { summary: { docs: number; ok: number; not_received: number; partial: number; qty_diff: number; open_cost: number }; docs: TransferDoc[] }
}

const ISSUE_CLS: Record<TransferDoc['issue'], string> = {
  ok: 'bg-emerald-50 text-emerald-700', not_received: 'bg-red-50 text-red-700', partial: 'bg-amber-50 text-amber-700', qty_diff: 'bg-orange-50 text-orange-700',
}

// 稽核：IVT 報廢／盤虧排行、調撥出貨 vs 收貨對帳
export function IvtChecksTab({ year, month }: { year: number; month: number }) {
  const t = useTranslations('IvtChecks')
  const locale = useLocale()
  const nf = (v: number) => Math.round(v).toLocaleString(locale === 'vi' ? 'vi-VN' : locale === 'en' ? 'en-US' : 'zh-TW')
  const qf = (v: number) => (Math.round(v * 100) / 100).toLocaleString(locale === 'vi' ? 'vi-VN' : locale === 'en' ? 'en-US' : 'zh-TW')
  const [view, setView] = useState<'loss' | 'transfer'>('loss')
  const [res, setRes] = useState<{ key: string; data: Data | null; err: string } | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [onlyIssue, setOnlyIssue] = useState(true)
  const key = `${year}-${month}`

  useEffect(() => {
    let alive = true
    fetch(`/api/inv/ivt-checks?year=${year}&month=${month}`)
      .then(async r => { const j = await r.json().catch(() => ({})); if (alive) setRes({ key, data: r.ok ? j : null, err: r.ok ? '' : (j.error || 'error') }) })
      .catch(() => { if (alive) setRes({ key, data: null, err: 'error' }) })
    return () => { alive = false }
  }, [year, month, key])

  if (!res || res.key !== key) return <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>
  if (!res.data) return <p className="text-sm text-red-600">{res.err}</p>
  const { losses, transfers } = res.data
  const docs = onlyIssue ? transfers.docs.filter(d => d.issue !== 'ok') : transfers.docs

  return (
    <div className="space-y-4">
      <div className="flex gap-1 p-1 bg-muted rounded-lg w-fit">
        {(['loss', 'transfer'] as const).map(v => (
          <button key={v} onClick={() => setView(v)} className={`px-3 py-1.5 rounded-md text-sm font-medium ${view === v ? 'bg-card text-primary shadow-sm' : 'text-muted-foreground'}`}>{t(v === 'loss' ? 'lossTab' : 'transferTab')}</button>
        ))}
      </div>

      {view === 'loss' ? (
        <div className="space-y-4">
          <p className="text-xs text-gray-500">{t('lossDesc', { range: losses.first_day ? `${losses.first_day} ~ ${losses.last_day}` : '—' })}</p>
          {losses.stores.length === 0 ? <p className="text-sm text-gray-400">{t('noData')}</p> : (
            <div className="rounded-xl border bg-white overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-left text-gray-500 border-b bg-gray-50">
                  <th className="py-2 px-3">{t('store')}</th><th className="px-2 text-right">{t('shortage')}</th><th className="px-2 text-right">{t('surplus')}</th><th className="px-2 text-right">{t('waste')}</th><th className="px-2 text-right">{t('net')}</th><th className="px-2 text-right">{t('revenue')}</th><th className="px-3 text-right">{t('netPct')}</th>
                </tr></thead>
                <tbody>{losses.stores.map(s => (
                  <Fragment key={s.store}>
                    <tr className="border-b hover:bg-gray-50 cursor-pointer" onClick={() => setOpen(open === s.store ? null : s.store)}>
                      <td className="py-1.5 px-3 font-medium whitespace-nowrap">{open === s.store ? <ChevronDown className="inline h-3.5 w-3.5" /> : <ChevronRight className="inline h-3.5 w-3.5" />} {s.store}{s.name && s.name !== s.store && <span className="ml-1 text-xs text-gray-400">{s.name}</span>}</td>
                      <td className="px-2 text-right tabular-nums text-red-600">{nf(s.shortage)}</td>
                      <td className="px-2 text-right tabular-nums text-emerald-600">{nf(s.surplus)}</td>
                      <td className="px-2 text-right tabular-nums text-amber-700">{nf(s.waste)}</td>
                      <td className={`px-2 text-right tabular-nums font-semibold ${s.net > 0 ? 'text-red-700' : 'text-emerald-700'}`}>{nf(s.net)}</td>
                      <td className="px-2 text-right tabular-nums text-gray-500">{s.revenue != null ? nf(s.revenue) : '—'}</td>
                      <td className={`px-3 text-right tabular-nums ${s.net_pct != null && s.net_pct > 1 ? 'text-red-600 font-medium' : 'text-gray-500'}`}>{s.net_pct != null ? `${s.net_pct.toFixed(2)}%` : '—'}</td>
                    </tr>
                    {open === s.store && (
                      <tr className="border-b bg-gray-50/60"><td colSpan={7} className="px-4 py-2 space-y-2">
                        {Object.keys(s.waste_by_reason).length > 0 && <div className="text-xs text-gray-600">{t('wasteReasons')}：{Object.entries(s.waste_by_reason).sort((a, b) => b[1] - a[1]).map(([r, v]) => `${r} ${nf(v)}`).join('、')}</div>}
                        <table className="w-full text-xs"><thead><tr className="text-gray-500 text-left"><th className="py-1">{t('item')}</th><th className="text-right">{t('shortageQty')}</th><th className="text-right">{t('surplusQty')}</th><th className="text-right">{t('wasteQty')}</th><th className="text-right">{t('netCost')}</th></tr></thead>
                          <tbody>{s.top_items.map(i => (
                            <tr key={i.item_id} className="border-t"><td className="py-1">{i.item_name} <span className="text-gray-400">{i.unit}</span></td><td className="text-right tabular-nums">{qf(i.shortage_qty)}</td><td className="text-right tabular-nums">{qf(i.surplus_qty)}</td><td className="text-right tabular-nums">{qf(i.waste_qty)}</td><td className={`text-right tabular-nums ${i.net_cost > 0 ? 'text-red-600' : 'text-emerald-600'}`}>{nf(i.net_cost)}</td></tr>
                          ))}</tbody></table>
                      </td></tr>
                    )}
                  </Fragment>
                ))}</tbody>
              </table>
            </div>
          )}
          {losses.items.length > 0 && (
            <div className="rounded-xl border bg-white overflow-x-auto">
              <div className="px-3 py-2 text-sm font-semibold border-b">{t('topItems')}</div>
              <table className="w-full text-sm"><thead><tr className="text-left text-gray-500 border-b"><th className="py-1.5 px-3">{t('item')}</th><th className="px-2 text-right">{t('shortage')}</th><th className="px-2 text-right">{t('surplus')}</th><th className="px-2 text-right">{t('waste')}</th><th className="px-2 text-right">{t('net')}</th><th className="px-3 text-right">{t('storeCount')}</th></tr></thead>
                <tbody>{losses.items.map(i => (
                  <tr key={i.item_id} className="border-b last:border-0"><td className="py-1.5 px-3">{i.item_name}</td><td className="px-2 text-right tabular-nums text-red-600">{nf(i.shortage)}</td><td className="px-2 text-right tabular-nums text-emerald-600">{nf(i.surplus)}</td><td className="px-2 text-right tabular-nums text-amber-700">{nf(i.waste)}</td><td className="px-2 text-right tabular-nums font-semibold">{nf(i.net)}</td><td className="px-3 text-right tabular-nums text-gray-500">{i.stores}</td></tr>
                ))}</tbody></table>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-gray-500">{t('transferDesc')}</p>
          <div className="flex flex-wrap gap-2 text-sm">
            <span className="px-2 py-1 rounded bg-gray-100">{t('docs', { n: transfers.summary.docs })}</span>
            <span className={`px-2 py-1 rounded ${ISSUE_CLS.ok}`}>{t('issue_ok')} {transfers.summary.ok}</span>
            <span className={`px-2 py-1 rounded ${ISSUE_CLS.not_received}`}>{t('issue_not_received')} {transfers.summary.not_received}</span>
            <span className={`px-2 py-1 rounded ${ISSUE_CLS.partial}`}>{t('issue_partial')} {transfers.summary.partial}</span>
            <span className={`px-2 py-1 rounded ${ISSUE_CLS.qty_diff}`}>{t('issue_qty_diff')} {transfers.summary.qty_diff}</span>
            <span className="px-2 py-1 rounded bg-red-50 text-red-700">{t('openCost', { v: nf(transfers.summary.open_cost) })}</span>
            <label className="ml-auto flex items-center gap-1 text-xs text-gray-600"><input type="checkbox" checked={onlyIssue} onChange={e => setOnlyIssue(e.target.checked)} />{t('onlyIssue')}</label>
          </div>
          <div className="rounded-xl border bg-white overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-gray-500 border-b bg-gray-50"><th className="py-2 px-3">{t('date')}</th><th className="px-2">{t('doc')}</th><th className="px-2">{t('fromTo')}</th><th className="px-2 text-right">{t('lines')}</th><th className="px-2 text-right">{t('cost')}</th><th className="px-2">{t('result')}</th><th className="px-3">{t('detail')}</th></tr></thead>
              <tbody>{docs.length === 0 ? <tr><td colSpan={7} className="py-6 text-center text-gray-400">{t('noIssue')}</td></tr> : docs.map(d => (
                <tr key={d.doc_id} className="border-b last:border-0 align-top">
                  <td className="py-1.5 px-3 whitespace-nowrap text-gray-500">{d.date}</td>
                  <td className="px-2 whitespace-nowrap">{d.doc_id}</td>
                  <td className="px-2 whitespace-nowrap">{d.from} → {d.to}</td>
                  <td className="px-2 text-right tabular-nums">{d.received_lines}/{d.lines}</td>
                  <td className="px-2 text-right tabular-nums">{nf(d.cost)}</td>
                  <td className="px-2 whitespace-nowrap"><span className={`text-xs px-2 py-0.5 rounded ${ISSUE_CLS[d.issue]}`}>{t(`issue_${d.issue}`)}</span>{d.days_open != null && <span className="ml-1 text-xs text-gray-500">{t('daysOpen', { n: d.days_open })}</span>}</td>
                  <td className="px-3 text-xs text-gray-600">
                    {d.received_date && <div>{t('receivedOn', { d: d.received_date })}</div>}
                    {d.missing.length > 0 && d.issue === 'partial' && <div>{t('missing')}：{d.missing.slice(0, 6).map(m => `${m.item_name} ${qf(m.qty)}${m.unit}`).join('、')}{d.missing.length > 6 ? '…' : ''}</div>}
                    {d.qty_diff.length > 0 && <div>{t('qtyDiff')}：{d.qty_diff.slice(0, 6).map(m => `${m.item_name} ${qf(m.sent)}→${qf(m.received)}${m.unit}`).join('、')}</div>}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
