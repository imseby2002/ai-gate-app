'use client'

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { Loader2, KeyRound, Copy, Check, Store, RefreshCw, ChevronDown, ChevronRight, AlertTriangle, Plug, Trophy, Download } from 'lucide-react'

interface Row {
  sales_date: string; store_uid: string; store_name: string; store_code: string | null
  tran_count: number; revenue_gross: number; revenue_net: number; discount_amount: number; partner_marketing_amount: number; imported_at: string
}
interface Data {
  isAdmin: boolean
  latestVersion: string
  keys: { id: string; name: string; created_at: string; last_seen_at: string | null; last_status: string | null; revoked_at: string | null; connector_version: string | null }[]
  maps: { store_uid: string; store_name: string; store_code: string | null }[]
  stores: { code: string; name: string }[]
  rows: Row[]
  today: string
  alert: { alert_enabled: boolean; alert_chat: string | null; alert_device_id: string | null; last_alerts: Record<string, string> } | null
  relayDevices: { id: string; name: string; last_seen_at: string | null }[]
}

// 連接器登入失敗時的 LINE 通知設定（透過手機中繼）
function AlertSettings({ data, busy, post, reload }: { data: Data; busy: boolean; post: (b: Record<string, unknown>) => Promise<unknown>; reload: () => void }) {
  const [enabled, setEnabled] = useState(data.alert?.alert_enabled ?? true)
  const [chat, setChat] = useState(data.alert?.alert_chat ?? '')
  const [device, setDevice] = useState(data.alert?.alert_device_id ?? '')
  const last = Object.entries(data.alert?.last_alerts ?? {}).sort((a, b) => b[1].localeCompare(a[1]))[0]
  return (
    <div className="border-t pt-3 space-y-2">
      <div className="text-xs font-medium text-gray-700">登入失敗通知（LINE 手機中繼）</div>
      <p className="text-xs text-gray-500">連接器發現 FABI 或 IVT 被登出時，由系統透過你的 LINE 手機中繼發訊息到指定聊天室；同一種通知 6 小時內只發一次。</p>
      {data.relayDevices.length === 0 && <p className="text-xs text-amber-600">尚未配對 LINE 手機中繼裝置；設定可以先存，配對完成後才會發送。</p>}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-1"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />啟用</label>
        <input value={chat} onChange={e => setChat(e.target.value)} placeholder="LINE 聊天室／群組名稱" className="h-8 w-56 rounded border border-gray-200 px-2" />
        <select value={device} onChange={e => setDevice(e.target.value)} className="h-8 rounded border border-gray-200 px-2">
          <option value="">第一支已配對手機</option>
          {data.relayDevices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <button disabled={busy} onClick={async () => { if (await post({ action: 'set_alert', alert_enabled: enabled, alert_chat: chat, alert_device_id: device })) { alert('已儲存'); reload() } }}
          className="h-8 px-3 rounded bg-emerald-600 text-white disabled:opacity-50">儲存</button>
        <button disabled={busy || !data.alert?.alert_chat} onClick={async () => { if (await post({ action: 'test_alert' })) alert('已排入手機中繼，手機上線後會發送') }}
          className="h-8 px-3 rounded border border-gray-200 disabled:opacity-50">發送測試</button>
      </div>
      {last && <p className="text-xs text-gray-400">最近一次通知：{new Date(last[1]).toLocaleString('zh-TW')}（{last[0]}）</p>}
    </div>
  )
}

interface Item {
  item_id: string; item_name: string; item_type: string | null; item_class: string | null; unit_name: string | null
  quantity: number; revenue_net: number; revenue_gross: number; stores: number
}
// 類別色（固定順序，依門市被選入時的位置分配，不隨排名重新上色）
const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647']
const shortNum = (n: number) => (Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : Math.abs(n) >= 1e3 ? `${Math.round(n / 1e3)}K` : String(Math.round(n)))

function StoreTrend({ from, to, item, type, hideFree, sortBy, cols, nameOf, onClearItem }: {
  from: string; to: string; item: { id: string; name: string } | null; type: string; hideFree: boolean
  sortBy: 'revenue_net' | 'quantity'; cols: string[]; nameOf: (c: string) => string; onClearItem: () => void
}) {
  const [res, setRes] = useState<{ key: string; rows: { sales_date: string; store_code: string; quantity: number; revenue_net: number }[]; err: string } | null>(null)
  const [picked, setPicked] = useState<(string | null)[] | null>(null) // 8 個色位，每位放一家門市
  const [showTable, setShowTable] = useState(false)
  const key = `${from}|${to}|${item?.id ?? ''}|${type}|${hideFree}`
  const loading = res?.key !== key

  useEffect(() => {
    let alive = true
    const k = `${from}|${to}|${item?.id ?? ''}|${type}|${hideFree}`
    const q = new URLSearchParams({ view: 'trend', from, to, item: item?.id ?? '', type, hideFree: hideFree ? '1' : '0' })
    fetch(`/api/sales-daily?${q}`)
      .then(async r => { const j = await r.json().catch(() => ({})); if (alive) setRes({ key: k, rows: r.ok ? j.rows ?? [] : [], err: r.ok ? '' : j.error || '讀取失敗' }) })
      .catch(() => { if (alive) setRes({ key: k, rows: [], err: '讀取失敗' }) })
    return () => { alive = false }
  }, [from, to, item?.id, type, hideFree])

  const slots = picked ?? Array.from({ length: SERIES.length }, (_, i) => cols[i] ?? null).map((c, i) => (i < 5 ? c : null))
  const chosen = slots.map((c, i) => ({ code: c, color: SERIES[i] })).filter((x): x is { code: string; color: string } => !!x.code)
  const toggle = (code: string) => {
    const cur = [...slots]
    const at = cur.indexOf(code)
    if (at >= 0) cur[at] = null
    else { const free = cur.indexOf(null); if (free < 0) return; cur[free] = code }
    setPicked(cur)
  }

  const dates = useMemo(() => {
    const out: string[] = []
    for (let d = from; d <= to; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10)) out.push(d)
    return out
  }, [from, to])
  const val = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of res?.rows ?? []) m.set(`${String(r.sales_date).slice(0, 10)}|${r.store_code}`, Number(r[sortBy]) || 0)
    return m
  }, [res?.rows, sortBy])
  const chart = dates.map(d => {
    const row: Record<string, string | number> = { date: d.slice(5) }
    for (const c of chosen) row[c.code] = val.get(`${d}|${c.code}`) ?? 0
    return row
  })
  const metric = sortBy === 'revenue_net' ? '營收（Net）' : '數量'

  return (
    <div className="rounded-lg border border-gray-100 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-sm">每日趨勢</span>
        <span className="text-gray-500">{item ? `品項：${item.name}` : `全部品項${type ? `（${type}）` : ''}`}・{metric}</span>
        {item && <button onClick={onClearItem} className="text-emerald-700 hover:underline">改看全部品項</button>}
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />}
        <button onClick={() => setShowTable(!showTable)} className="ml-auto h-7 px-2 rounded border border-gray-200">{showTable ? '看圖' : '看表格'}</button>
      </div>
      <div className="flex flex-wrap gap-1.5 text-xs">
        {cols.map(c => {
          const slot = slots.indexOf(c)
          const on = slot >= 0
          return (
            <button key={c} onClick={() => toggle(c)} title={nameOf(c)}
              disabled={!on && !slots.includes(null)}
              className={`h-6 px-2 rounded-full border flex items-center gap-1 ${on ? 'border-gray-300 bg-white' : 'border-gray-200 text-gray-400'} disabled:opacity-40`}>
              <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ background: on ? SERIES[slot] : '#d4d4d4' }} />{c}
            </button>
          )
        })}
        <span className="text-gray-400 self-center">最多同時比較 8 家</span>
      </div>
      {res?.err && !loading ? <p className="text-xs text-red-500">{res.err}</p> : chosen.length === 0 ? <p className="text-xs text-gray-400 py-6 text-center">點上方門市加入比較</p> : showTable ? (
        <div className="overflow-x-auto">
          <table className="text-xs whitespace-nowrap">
            <thead className="text-gray-500"><tr><th className="text-left pr-3 py-1">日期</th>{chosen.map(c => <th key={c.code} className="text-right px-2">{c.code}</th>)}</tr></thead>
            <tbody>
              {dates.map(d => (
                <tr key={d} className="border-t"><td className="pr-3 py-1">{d}</td>{chosen.map(c => <td key={c.code} className="text-right px-2">{fmt(val.get(`${d}|${c.code}`) ?? 0)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="h-64">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={chart} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
              <CartesianGrid stroke="#eeeeee" vertical={false} />
              <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#e5e7eb' }} minTickGap={16} />
              <YAxis tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} width={44} tickFormatter={shortNum} />
              <Tooltip formatter={(v, n) => [fmt(Number(v)), `${n}・${nameOf(String(n))}`]} labelFormatter={l => `日期 ${l}`}
                itemSorter={it => -Number(it.value)} contentStyle={{ fontSize: 12, borderRadius: 8 }} />
              {chosen.map(c => <Line key={c.code} type="monotone" dataKey={c.code} stroke={c.color} strokeWidth={2} dot={dates.length <= 14 ? { r: 3 } : false} activeDot={{ r: 4 }} isAnimationActive={false} />)}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  )
}

interface Cell { item_id: string; store_code: string; quantity: number; revenue_net: number }
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)

function ItemRanking({ stores, latest }: { stores: { code: string; name: string }[]; latest: string }) {
  const [to, setTo] = useState(latest)
  const [from, setFrom] = useState(addDays(latest, -6))
  const [store, setStore] = useState('')
  const [type, setType] = useState('')
  const [sortBy, setSortBy] = useState<'revenue_net' | 'quantity'>('revenue_net')
  const [hideFree, setHideFree] = useState(true)
  const [limit, setLimit] = useState(30)
  const [mode, setMode] = useState<'rank' | 'compare'>('rank')
  const [trendItem, setTrendItem] = useState<{ id: string; name: string } | null>(null)
  const [res, setRes] = useState<{ key: string; items: Item[]; matrix: Cell[]; err: string } | null>(null)
  const qStore = mode === 'compare' ? '' : store
  const qkey = `${from}|${to}|${qStore}`
  const loading = res?.key !== qkey
  const items = res?.items ?? null
  const err = loading ? '' : res?.err ?? ''

  useEffect(() => {
    let alive = true
    const key = `${from}|${to}|${qStore}`
    fetch(`/api/sales-daily?view=items&matrix=1&from=${from}&to=${to}&store=${encodeURIComponent(qStore)}`)
      .then(async r => {
        const j = await r.json().catch(() => ({}))
        if (alive) setRes({ key, items: r.ok ? j.items ?? [] : [], matrix: r.ok ? j.matrix ?? [] : [], err: r.ok ? '' : j.error || '讀取失敗' })
      })
      .catch(() => { if (alive) setRes({ key, items: [], matrix: [], err: '讀取失敗' }) })
    return () => { alive = false }
  }, [from, to, qStore])

  const types = useMemo(() => Array.from(new Set((items ?? []).map(i => i.item_type || '（未分類）'))).sort(), [items])
  const list = useMemo(() => {
    const l = (items ?? []).filter(i => (!hideFree || Number(i.revenue_net) !== 0) && (!type || (i.item_type || '（未分類）') === type))
    return l.sort((a, b) => Number(b[sortBy]) - Number(a[sortBy]))
  }, [items, hideFree, type, sortBy])
  const total = list.reduce((a, i) => a + Number(i[sortBy] || 0), 0)
  const nameOf = (code: string) => stores.find(s => s.code === code)?.name ?? code
  // 門市比較：品項 × 門市
  const cmp = useMemo(() => {
    const cell = new Map<string, number>()
    const storeTotal = new Map<string, number>()
    const shown = new Set(list.map(i => i.item_id))
    for (const c of res?.matrix ?? []) {
      if (!shown.has(c.item_id)) continue
      const v = Number(c[sortBy]) || 0
      cell.set(`${c.item_id}|${c.store_code}`, v)
      storeTotal.set(c.store_code, (storeTotal.get(c.store_code) ?? 0) + v)
    }
    const cols = Array.from(storeTotal.entries()).sort((a, b) => b[1] - a[1]).map(([code]) => code)
    return { cell, cols, storeTotal }
  }, [res?.matrix, list, sortBy])
  const presets: [string, number][] = [['1 天', 0], ['7 天', 6], ['30 天', 29]]

  const exportExcel = async () => {
    const XLSX = await import('xlsx')
    if (mode === 'compare') {
      const metric = sortBy === 'revenue_net' ? 'Net' : '數量'
      const head = ['排名', '品項代碼', '品項', '類型', `合計（${metric}）`, ...cmp.cols.map(c => `${c}・${nameOf(c)}`)]
      const body = list.map((i, idx) => [idx + 1, i.item_id, i.item_name, i.item_type ?? '', Math.round(Number(i[sortBy])), ...cmp.cols.map(c => Math.round(cmp.cell.get(`${i.item_id}|${c}`) ?? 0))])
      const foot = ['', '', '門市合計', '', Math.round(total), ...cmp.cols.map(c => Math.round(cmp.storeTotal.get(c) ?? 0))]
      const ws = XLSX.utils.aoa_to_sheet([
        [`品項門市比較（${metric}） ${from} ～ ${to}`], [`類型：${type || '全部'}${hideFree ? '　已隱藏 0 元選項' : ''}`], [], head, ...body, foot,
      ])
      ws['!cols'] = [6, 12, 36, 16, 14, ...cmp.cols.map(() => 12)].map(w => ({ wch: w }))
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, '門市比較')
      XLSX.writeFile(wb, `品項門市比較_${from}_${to}.xlsx`)
      return
    }
    const storeLabel = store ? `${store}・${stores.find(s => s.code === store)?.name ?? ''}` : '全部門市'
    const rows = list.map((i, idx) => ({
      排名: idx + 1, 品項代碼: i.item_id, 品項: i.item_name, 類型: i.item_type ?? '', 分類: i.item_class ?? '', 單位: i.unit_name ?? '',
      數量: Number(i.quantity), 'Gross': Math.round(Number(i.revenue_gross)), 'Net': Math.round(Number(i.revenue_net)),
      '佔比(%)': total ? Number(((Number(i[sortBy]) / total) * 100).toFixed(2)) : 0, 門市數: Number(i.stores),
    }))
    const ws = XLSX.utils.aoa_to_sheet([
      [`品項排行 ${from} ～ ${to}`], [`門市：${storeLabel}　類型：${type || '全部'}　排序：${sortBy === 'revenue_net' ? '營收（Net）' : '數量'}${hideFree ? '　已隱藏 0 元選項' : ''}`], [],
    ])
    XLSX.utils.sheet_add_json(ws, rows, { origin: 'A4' })
    ws['!cols'] = [6, 12, 36, 16, 12, 8, 10, 14, 14, 9, 8].map(w => ({ wch: w }))
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, '品項排行')
    XLSX.writeFile(wb, `品項排行_${from}_${to}${store ? `_${store}` : ''}.xlsx`)
  }

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Trophy className="h-4 w-4 text-amber-500" />
        <h2 className="font-semibold text-sm">品項排行</h2>
        <div className="flex rounded border border-gray-200 overflow-hidden text-xs">
          {([['rank', '排行'], ['compare', '門市比較']] as const).map(([m, label]) => (
            <button key={m} onClick={() => setMode(m)} className={`h-7 px-2 ${mode === m ? 'bg-emerald-600 text-white' : 'bg-white'}`}>{label}</button>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs">
          {presets.map(([label, n]) => (
            <button key={label} onClick={() => { setTo(latest); setFrom(addDays(latest, -n)) }}
              className={`h-7 px-2 rounded border ${to === latest && from === addDays(latest, -n) ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : 'border-gray-200'}`}>近 {label}</button>
          ))}
          <input type="date" value={from} max={to} onChange={e => e.target.value && setFrom(e.target.value)} className="h-7 rounded border border-gray-200 px-1" />
          <span>～</span>
          <input type="date" value={to} min={from} onChange={e => e.target.value && setTo(e.target.value)} className="h-7 rounded border border-gray-200 px-1" />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select value={store} onChange={e => setStore(e.target.value)} disabled={mode === 'compare'} className="h-7 rounded border border-gray-200 px-1 disabled:opacity-40">
          <option value="">全部門市</option>
          {stores.map(s => <option key={s.code} value={s.code}>{s.code}・{s.name}</option>)}
        </select>
        <select value={type} onChange={e => setType(e.target.value)} className="h-7 rounded border border-gray-200 px-1">
          <option value="">全部類型</option>
          {types.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <select value={sortBy} onChange={e => setSortBy(e.target.value as 'revenue_net' | 'quantity')} className="h-7 rounded border border-gray-200 px-1">
          <option value="revenue_net">依營收（Net）</option>
          <option value="quantity">依數量</option>
        </select>
        <label className="flex items-center gap-1"><input type="checkbox" checked={hideFree} onChange={e => setHideFree(e.target.checked)} />隱藏 0 元選項（糖、冰等）</label>
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />}
        <button onClick={exportExcel} disabled={loading || list.length === 0}
          className="ml-auto h-7 px-2 rounded border border-gray-200 flex items-center gap-1 disabled:opacity-40"><Download className="h-3.5 w-3.5" />匯出 Excel</button>
      </div>
      {err ? <p className="text-xs text-red-500">{err}</p> : list.length === 0 ? <p className="text-xs text-gray-400 py-4 text-center">{loading ? '讀取中…' : '這段期間沒有品項資料'}</p> : mode === 'compare' ? (
        <>
          <StoreTrend from={from} to={to} item={trendItem} type={type} hideFree={hideFree} sortBy={sortBy}
            cols={cmp.cols} nameOf={nameOf} onClearItem={() => setTrendItem(null)} />
          <div className="overflow-x-auto">
            <table className="text-xs whitespace-nowrap">
              <thead className="text-gray-500"><tr>
                <th className="text-left py-1 pr-2 sticky left-0 bg-white">品項</th>
                <th className="text-right px-2">合計</th>
                {cmp.cols.map(c => <th key={c} className="text-right px-2" title={nameOf(c)}>{c}</th>)}
              </tr></thead>
              <tbody>
                {list.slice(0, limit).map((i, idx) => {
                  const vals = cmp.cols.map(c => cmp.cell.get(`${i.item_id}|${c}`) ?? 0)
                  const max = Math.max(...vals, 0)
                  return (
                    <tr key={i.item_id} onClick={() => setTrendItem(trendItem?.id === i.item_id ? null : { id: i.item_id, name: i.item_name })}
                      className={`border-t cursor-pointer hover:bg-gray-50 ${trendItem?.id === i.item_id ? 'outline outline-1 outline-emerald-400' : ''}`}>
                      <td className="py-1.5 pr-2 sticky left-0 bg-white max-w-[220px] truncate" title={`${i.item_name}（點一下看每日趨勢）`}><span className="text-gray-400 mr-1">{idx + 1}</span>{i.item_name}</td>
                      <td className="text-right px-2 font-medium">{fmt(Number(i[sortBy]))}</td>
                      {vals.map((v, k) => (
                        <td key={cmp.cols[k]} className={`text-right px-2 ${v === 0 ? 'text-gray-300' : ''}`}
                          style={v && max ? { backgroundColor: `rgba(16,185,129,${(0.08 + 0.42 * (v / max)).toFixed(2)})` } : undefined}>{v ? fmt(v) : '—'}</td>
                      ))}
                    </tr>
                  )
                })}
                <tr className="border-t-2 font-medium">
                  <td className="py-1.5 pr-2 sticky left-0 bg-white">門市合計</td>
                  <td className="text-right px-2">{fmt(total)}</td>
                  {cmp.cols.map(c => <td key={c} className="text-right px-2">{fmt(cmp.storeTotal.get(c) ?? 0)}</td>)}
                </tr>
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between text-xs text-gray-500">
            <span>顯示{sortBy === 'revenue_net' ? '營收（Net）' : '數量'}；每列顏色越深表示該品項在該門市賣得越多。門市依合計由高到低排列。點品項可看該品項的每日趨勢。</span>
            {list.length > limit && <button onClick={() => setLimit(limit + 50)} className="text-emerald-700 hover:underline">顯示更多</button>}
          </div>
        </>
      ) : (
        <>
          <table className="w-full text-xs">
            <thead className="text-gray-500"><tr>
              <th className="text-left py-1 w-8">#</th><th className="text-left">品項</th><th className="text-left hidden sm:table-cell">類型</th>
              <th className="text-right">數量</th><th className="text-right">Net</th><th className="text-right">佔比</th><th className="text-right hidden sm:table-cell">門市數</th>
            </tr></thead>
            <tbody>
              {list.slice(0, limit).map((i, idx) => (
                <tr key={i.item_id} className="border-t">
                  <td className="py-1.5 text-gray-400">{idx + 1}</td>
                  <td>{i.item_name}<span className="ml-1 text-gray-400">{i.item_id}</span></td>
                  <td className="hidden sm:table-cell text-gray-500">{i.item_type || '—'}</td>
                  <td className="text-right">{fmt(i.quantity)}{i.unit_name ? <span className="text-gray-400"> {i.unit_name}</span> : null}</td>
                  <td className="text-right font-medium">{fmt(i.revenue_net)}</td>
                  <td className="text-right text-gray-500">{total ? `${((Number(i[sortBy]) / total) * 100).toFixed(1)}%` : '—'}</td>
                  <td className="text-right hidden sm:table-cell text-gray-500">{i.stores}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex items-center justify-between text-xs text-gray-500">
            <span>共 {list.length} 個品項；{sortBy === 'revenue_net' ? `Net 合計 ${fmt(total)}` : `數量合計 ${fmt(total)}`}</span>
            {list.length > limit && <button onClick={() => setLimit(limit + 50)} className="text-emerald-700 hover:underline">顯示更多</button>}
          </div>
        </>
      )}
    </div>
  )
}

const fmt = (n: number) => Math.round(Number(n) || 0).toLocaleString('vi-VN')
const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—')

// 付款方式（FABI B07）：全品牌各付款方式合計，及各門市 × 付款方式金額
interface PayRow { sales_date: string; store_uid: string; store_code: string | null; payment_method_id: string; payment_method_name: string | null; total_bill: number; total_count: number; total_amount: number; payment_fee_amount: number }
function PaymentMethods({ stores, latest }: { stores: { code: string; name: string }[]; latest: string }) {
  const [to, setTo] = useState(latest)
  const [from, setFrom] = useState(addDays(latest, -6))
  const [res, setRes] = useState<{ key: string; rows: PayRow[]; err: string } | null>(null)
  const key = `${from}|${to}`
  useEffect(() => {
    let alive = true
    fetch(`/api/sales-daily?view=payments&from=${from}&to=${to}`).then(r => r.json().then(j => ({ ok: r.ok, j })))
      .then(({ ok, j }) => { if (alive) setRes({ key, rows: ok ? j.rows ?? [] : [], err: ok ? '' : j.error || '讀取失敗' }) })
      .catch(e => { if (alive) setRes({ key, rows: [], err: String(e) }) })
    return () => { alive = false }
  }, [from, to, key])
  const loading = res?.key !== key
  const rows = loading ? [] : res?.rows ?? []
  const nameOf = new Map(stores.map(s => [s.code, s.name]))
  const brand = new Map<string, { name: string; amount: number; bills: number; fee: number }>()
  const byStore = new Map<string, Map<string, number>>()
  for (const r of rows) {
    if (!r.store_uid) {
      const v = brand.get(r.payment_method_id) ?? { name: r.payment_method_name || r.payment_method_id, amount: 0, bills: 0, fee: 0 }
      v.amount += Number(r.total_amount); v.bills += Number(r.total_bill); v.fee += Number(r.payment_fee_amount)
      brand.set(r.payment_method_id, v)
    } else {
      const k = r.store_code ? nameOf.get(r.store_code) ?? r.store_code : r.store_uid.slice(0, 8)
      const m = byStore.get(k) ?? new Map<string, number>()
      m.set(r.payment_method_id, (m.get(r.payment_method_id) ?? 0) + Number(r.total_amount))
      byStore.set(k, m)
    }
  }
  const methods = [...brand.entries()].sort((a, b) => b[1].amount - a[1].amount)
  const total = methods.reduce((a, [, v]) => a + v.amount, 0)
  const storeList = [...byStore.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium text-gray-800">付款方式</span>
        <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-8 rounded border border-gray-200 px-2" />
        <span>～</span>
        <input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-8 rounded border border-gray-200 px-2" />
        {loading && <Loader2 className="h-4 w-4 animate-spin text-gray-400" />}
      </div>
      {res?.err && <p className="text-sm text-red-600">{res.err}</p>}
      {!loading && !methods.length && <p className="text-sm text-gray-400">這段期間沒有付款方式資料（連接器 v1.7.0 起每天一併匯入；舊日期可用補抓日期範圍重抓）。</p>}
      {methods.length > 0 && (
        <table className="w-full text-sm">
          <thead><tr className="text-left text-gray-500 border-b"><th className="py-2">付款方式</th><th className="text-right">金額</th><th className="text-right">占比</th><th className="text-right">單數</th><th className="text-right">手續費</th></tr></thead>
          <tbody>
            {methods.map(([id, v]) => (
              <tr key={id} className="border-b last:border-0">
                <td className="py-1.5">{v.name}</td><td className="text-right">{fmt(v.amount)}</td>
                <td className="text-right text-gray-500">{total ? `${((v.amount / total) * 100).toFixed(1)}%` : '—'}</td>
                <td className="text-right">{fmt(v.bills)}</td><td className="text-right text-gray-500">{v.fee ? fmt(v.fee) : ''}</td>
              </tr>
            ))}
            <tr className="font-medium"><td className="py-1.5">合計</td><td className="text-right">{fmt(total)}</td><td /><td className="text-right">{fmt(methods.reduce((a, [, v]) => a + v.bills, 0))}</td><td /></tr>
          </tbody>
        </table>
      )}
      {storeList.length > 0 && (
        <div className="overflow-x-auto">
          <div className="text-xs text-gray-500 mb-1">各門市金額</div>
          <table className="w-full text-xs">
            <thead><tr className="text-left text-gray-500 border-b"><th className="py-1.5 pr-2">門市</th>{methods.map(([id, v]) => <th key={id} className="text-right px-1 whitespace-nowrap">{v.name}</th>)}<th className="text-right pl-2">合計</th></tr></thead>
            <tbody>
              {storeList.map(([name, m]) => (
                <tr key={name} className="border-b last:border-0">
                  <td className="py-1 pr-2 whitespace-nowrap">{name}</td>
                  {methods.map(([id]) => <td key={id} className="text-right px-1">{m.get(id) ? fmt(m.get(id)!) : ''}</td>)}
                  <td className="text-right pl-2 font-medium">{fmt([...m.values()].reduce((a, b) => a + b, 0))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export default function SalesDailyPage() {
  const [data, setData] = useState<Data | null>(null)
  const [loading, setLoading] = useState(true)
  const [forbidden, setForbidden] = useState(false)
  const [days, setDays] = useState(31)
  const [newKey, setNewKey] = useState('')
  const [copied, setCopied] = useState(false)
  const [open, setOpen] = useState<string>('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await fetch(`/api/sales-daily?days=${days}`)
      if (r.status === 403 || r.status === 401) { setForbidden(true); return }
      setData(await r.json())
    } finally { setLoading(false) }
  }, [days])
  useEffect(() => { load() }, [load])

  const post = async (body: Record<string, unknown>) => {
    setBusy(true)
    try {
      const r = await fetch('/api/sales-daily', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { alert(j.error || '操作失敗'); return null }
      return j
    } finally { setBusy(false) }
  }

  const createKey = async () => {
    const name = prompt('連接器名稱（例如：辦公室電腦 Edge）', '辦公室電腦')
    if (name === null) return
    const j = await post({ action: 'create_key', name })
    if (j?.key) { setNewKey(j.key); load() }
  }

  const byDate = useMemo(() => {
    const m = new Map<string, Row[]>()
    for (const r of data?.rows ?? []) m.set(r.sales_date, [...(m.get(r.sales_date) ?? []), r])
    return Array.from(m.entries()).sort((a, b) => b[0].localeCompare(a[0]))
  }, [data?.rows])

  const unmapped = (data?.maps ?? []).filter(m => !m.store_code)
  const storeName = (code: string | null) => data?.stores.find(s => s.code === code)?.name ?? code ?? ''

  if (forbidden) return <div className="flex h-full items-center justify-center p-8 text-sm text-gray-500">僅總務或門市單位可使用</div>
  if (loading && !data) return <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>
  if (!data) return null

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 space-y-5">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-emerald-100 flex items-center justify-center"><Store className="h-5 w-5 text-emerald-600" /></div>
        <div>
          <h1 className="text-2xl font-bold">POS 每日營收（FABI）</h1>
          <p className="text-sm text-gray-500">由瀏覽器連接器每天越南時間 23:20 自動從 FABI 匯入；漏抓的日子會自動補（最近 14 天）。日期以越南時間計。</p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <select value={days} onChange={e => setDays(Number(e.target.value))} className="h-9 rounded-lg border border-gray-200 bg-white px-2 text-sm">
            {[7, 31, 62, 120].map(d => <option key={d} value={d}>近 {d} 天</option>)}
          </select>
          <button onClick={load} className="h-9 px-3 rounded-lg border border-gray-200 text-sm flex items-center gap-1"><RefreshCw className="h-4 w-4" />重新整理</button>
        </div>
      </div>

      {data.isAdmin && (
        <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Plug className="h-4 w-4 text-gray-500" />
            <h2 className="font-semibold text-sm">瀏覽器連接器</h2>
            <button onClick={createKey} disabled={busy} className="ml-auto h-8 px-3 rounded-lg bg-emerald-600 text-white text-xs flex items-center gap-1 disabled:opacity-50">
              <KeyRound className="h-3.5 w-3.5" />產生連接器金鑰
            </button>
          </div>
          <ol className="text-xs text-gray-600 list-decimal pl-5 space-y-0.5">
            <li>下載 <a href={`/connector/fabi-connector.zip?v=${data.latestVersion}`} className="text-emerald-700 underline">fabi-connector.zip</a>（最新版 v{data.latestVersion}），解壓縮到固定資料夾；更新時覆蓋舊資料夾後，到擴充功能頁按「重新載入」。</li>
            <li>Edge 開 <code>edge://extensions</code>（Chrome 為 <code>chrome://extensions</code>），打開「開發人員模式」→「載入解壓縮」選該資料夾。</li>
            <li>按右上「產生連接器金鑰」，點擴充套件圖示貼上金鑰與系統網址後儲存。</li>
            <li>在同一個瀏覽器登入 fabi.ipos.vn 一次，按擴充套件的「立即執行」測試。之後每天越南時間 23:20 自動執行。</li>
          </ol>
          {newKey && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs space-y-2">
              <div className="font-medium text-amber-800">金鑰只顯示這一次，請複製貼到擴充套件的設定頁：</div>
              <div className="flex items-center gap-2">
                <code className="flex-1 break-all bg-white border rounded px-2 py-1">{newKey}</code>
                <button onClick={() => { navigator.clipboard.writeText(newKey); setCopied(true); setTimeout(() => setCopied(false), 1500) }}
                  className="h-7 px-2 rounded border bg-white flex items-center gap-1">{copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}複製</button>
              </div>
            </div>
          )}
          {data.keys.length === 0 ? <p className="text-xs text-gray-400">尚未建立連接器。</p> : (
            <table className="w-full text-xs">
              <thead><tr className="text-gray-500 text-left"><th className="py-1">名稱</th><th>版本</th><th>建立</th><th>最後連線</th><th>最後狀態</th><th /></tr></thead>
              <tbody>
                {data.keys.map(k => (
                  <tr key={k.id} className="border-t">
                    <td className="py-1.5">{k.name}{k.revoked_at && <span className="ml-1 text-red-500">（已停用）</span>}</td>
                    <td className={k.connector_version && k.connector_version !== data.latestVersion ? 'text-amber-600' : ''}>
                      {k.connector_version ? `v${k.connector_version}` : '—'}{k.connector_version && k.connector_version !== data.latestVersion ? '（請更新）' : ''}
                    </td>
                    <td>{when(k.created_at)}</td>
                    <td>{when(k.last_seen_at)}</td>
                    <td className="max-w-[260px] truncate" title={k.last_status ?? ''}>{k.last_status ?? '—'}</td>
                    <td className="text-right">{!k.revoked_at && (
                      <button onClick={async () => { if (confirm('停用這把金鑰？使用它的連接器將無法再上傳。')) { await post({ action: 'revoke_key', id: k.id }); load() } }}
                        className="text-red-500 hover:underline">停用</button>
                    )}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <AlertSettings key={JSON.stringify(data.alert)} data={data} busy={busy} post={post} reload={load} />
        </div>
      )}

      {data.maps.length > 0 && (
        <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-2">
          <div className="flex items-center gap-2">
            <h2 className="font-semibold text-sm">FABI 門市對應</h2>
            {unmapped.length > 0 && <span className="text-xs text-amber-600 flex items-center gap-1"><AlertTriangle className="h-3.5 w-3.5" />{unmapped.length} 家尚未對應，營收不會算進門市</span>}
          </div>
          <div className="grid sm:grid-cols-2 gap-x-6 gap-y-1.5">
            {data.maps.map(m => (
              <div key={m.store_uid} className="flex items-center gap-2 text-xs">
                <span className="flex-1 truncate" title={m.store_name}>{m.store_name}</span>
                <select value={m.store_code ?? ''} disabled={!data.isAdmin || busy}
                  onChange={async e => { await post({ action: 'set_map', store_uid: m.store_uid, store_code: e.target.value }); load() }}
                  className={`h-7 rounded border px-1 ${m.store_code ? 'border-gray-200' : 'border-amber-300 bg-amber-50'}`}>
                  <option value="">（未對應）</option>
                  {data.stores.map(s => <option key={s.code} value={s.code}>{s.code}・{s.name}</option>)}
                </select>
              </div>
            ))}
          </div>
        </div>
      )}

      {byDate.length > 0 && <ItemRanking stores={data.stores} latest={byDate[0][0]} />}

      {byDate.length > 0 && <PaymentMethods stores={data.stores} latest={byDate[0][0]} />}

      <div className="rounded-xl border border-gray-200 bg-white">
        {byDate.length === 0 ? <p className="p-8 text-center text-sm text-gray-400">尚無資料。安裝並設定連接器後，會在越南時間 23:20 自動匯入。</p> : (
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-500 text-xs"><tr>
              <th className="text-left px-3 py-2">日期</th><th className="text-right px-3">門市數</th><th className="text-right px-3">單數</th>
              <th className="text-right px-3">Gross</th><th className="text-right px-3">折扣</th><th className="text-right px-3">Net</th><th className="text-right px-3">匯入時間</th>
            </tr></thead>
            <tbody>
              {byDate.map(([d, rows]) => {
                const sum = (k: keyof Row) => rows.reduce((a, r) => a + Number(r[k] || 0), 0)
                const isOpen = open === d
                return (
                  <Fragment key={d}>
                    <tr className="border-t cursor-pointer hover:bg-gray-50" onClick={() => setOpen(isOpen ? '' : d)}>
                      <td className="px-3 py-2 flex items-center gap-1">{isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}{d}</td>
                      <td className="text-right px-3">{rows.length}</td>
                      <td className="text-right px-3">{fmt(sum('tran_count'))}</td>
                      <td className="text-right px-3">{fmt(sum('revenue_gross'))}</td>
                      <td className="text-right px-3">{fmt(sum('discount_amount'))}</td>
                      <td className="text-right px-3 font-medium">{fmt(sum('revenue_net'))}</td>
                      <td className="text-right px-3 text-xs text-gray-400">{when(rows.map(r => r.imported_at).sort().pop())}</td>
                    </tr>
                    {isOpen && [...rows].sort((a, b) => b.revenue_net - a.revenue_net).map(r => (
                      <tr key={d + r.store_uid} className="bg-gray-50/60 text-xs">
                        <td className="pl-8 py-1.5">{r.store_code ? `${r.store_code}・${storeName(r.store_code)}` : <span className="text-amber-600">{r.store_name}（未對應）</span>}</td>
                        <td />
                        <td className="text-right px-3">{fmt(r.tran_count)}</td>
                        <td className="text-right px-3">{fmt(r.revenue_gross)}</td>
                        <td className="text-right px-3">{fmt(r.discount_amount)}</td>
                        <td className="text-right px-3">{fmt(r.revenue_net)}</td>
                        <td />
                      </tr>
                    ))}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
