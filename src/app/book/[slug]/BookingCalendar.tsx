'use client'
import { useMemo, useState, type CSSProperties } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'

const WEEK = ['日', '一', '二', '三', '四', '五', '六']

function ymd(d: Date) { return d.toISOString().slice(0, 10) }
function addDays(s: string, n: number) {
  const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return ymd(d)
}
function nightsBetween(ci: string, co: string) {
  return Math.max(0, Math.round((new Date(`${co}T00:00:00Z`).getTime() - new Date(`${ci}T00:00:00Z`).getTime()) / 86400000))
}

// 判斷 [ci, co) 這些夜是否都可訂（co 當天的夜不算，因為當天退房）
function rangeFree(ci: string, co: string, unavailable: Set<string>) {
  for (let d = ci; d < co; d = addDays(d, 1)) if (unavailable.has(d)) return false
  return true
}

interface Props {
  unavailable: Set<string>
  checkIn: string
  checkOut: string
  onChange: (ci: string, co: string) => void
  accent: string
  minNights?: number
}

export default function BookingCalendar({ unavailable, checkIn, checkOut, onChange, accent, minNights = 1 }: Props) {
  const today = ymd(new Date())
  const [view, setView] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() } })

  const maxView = useMemo(() => { const d = new Date(); d.setMonth(d.getMonth() + 12); return { y: d.getFullYear(), m: d.getMonth() } }, [])
  const canPrev = view.y > new Date().getFullYear() || (view.y === new Date().getFullYear() && view.m > new Date().getMonth())
  const canNext = view.y < maxView.y || (view.y === maxView.y && view.m < maxView.m)

  const cells = useMemo(() => {
    const first = new Date(view.y, view.m, 1)
    const lead = first.getDay()
    const days = new Date(view.y, view.m + 1, 0).getDate()
    const out: (string | null)[] = []
    for (let i = 0; i < lead; i++) out.push(null)
    for (let d = 1; d <= days; d++) out.push(ymd(new Date(view.y, view.m, d)))
    return out
  }, [view])

  function pick(day: string) {
    // 開始新的選擇：已選完整區間、或還沒選入住、或點的日期 <= 入住
    if (!checkIn || (checkIn && checkOut) || day <= checkIn) {
      if (unavailable.has(day)) return            // 已滿的夜不能當入住日
      onChange(day, '')
      return
    }
    // 已有入住、選退房：中間不可有已訂的夜
    if (rangeFree(checkIn, day, unavailable)) onChange(checkIn, day)
    else { if (!unavailable.has(day)) onChange(day, '') }  // 跨到已訂夜 → 以此日重新當入住
  }

  const inRange = (day: string) => checkIn && checkOut && day >= checkIn && day < checkOut

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <button type="button" disabled={!canPrev}
          onClick={() => setView(v => ({ ...v, ...(v.m === 0 ? { y: v.y - 1, m: 11 } : { m: v.m - 1 }) }))}
          className="p-1.5 rounded-lg hover:bg-gray-100 disabled:opacity-30 disabled:hover:bg-transparent">
          <ChevronLeft className="h-4 w-4" />
        </button>
        <div className="text-sm font-semibold text-gray-800">{view.y} 年 {view.m + 1} 月</div>
        <button type="button" disabled={!canNext}
          onClick={() => setView(v => ({ ...v, ...(v.m === 11 ? { y: v.y + 1, m: 0 } : { m: v.m + 1 }) }))}
          className="p-1.5 rounded-lg hover:bg-gray-100 disabled:opacity-30 disabled:hover:bg-transparent">
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-7 text-center text-[11px] text-gray-400 mb-1">
        {WEEK.map(w => <div key={w} className="py-1">{w}</div>)}
      </div>

      <div className="grid grid-cols-7 gap-0.5">
        {cells.map((day, i) => {
          if (!day) return <div key={i} />
          const past = day < today
          const nightFull = unavailable.has(day)
          const isCI = day === checkIn
          const isCO = day === checkOut
          const mid = inRange(day) && !isCI
          // 退房日可落在「已訂的夜」當天（當天別人入住、你早上退房）；但一般已滿夜不可當入住。
          const selectable = !past && (!nightFull || (!!checkIn && !checkOut && day > checkIn && rangeFree(checkIn, day, unavailable)))
          const dayNum = Number(day.slice(8))

          let bg = '', color = '', style: CSSProperties = {}
          if (isCI || isCO) { style = { backgroundColor: accent, color: '#fff' } }
          else if (mid) { style = { backgroundColor: `${accent}22` } ; color = 'text-gray-900' }
          else if (past) { color = 'text-gray-300' }
          else if (nightFull) { bg = 'bg-gray-100'; color = 'text-gray-300 line-through' }
          else { color = 'text-gray-800' }

          return (
            <button key={i} type="button" disabled={!selectable && !isCI && !isCO}
              onClick={() => pick(day)}
              className={`relative aspect-square rounded-lg text-sm flex flex-col items-center justify-center transition-colors ${bg} ${color} ${selectable ? 'hover:bg-gray-100 cursor-pointer' : 'cursor-not-allowed'}`}
              style={style}>
              <span>{dayNum}</span>
              {nightFull && !isCI && !isCO && !past && <span className="text-[9px] leading-none mt-0.5">滿</span>}
            </button>
          )
        })}
      </div>

      <div className="flex items-center gap-4 mt-3 text-[11px] text-gray-400">
        <span className="flex items-center gap-1"><span className="inline-block w-3 h-3 rounded" style={{ backgroundColor: accent }} />入住/退房</span>
        <span className="flex items-center gap-1"><span className="inline-block w-3 h-3 rounded bg-gray-100 border" />已訂滿</span>
      </div>
      {checkIn && !checkOut && <p className="text-xs mt-2" style={{ color: accent }}>已選入住 {checkIn}，請再點選退房日期{minNights > 1 ? `（最少 ${minNights} 晚）` : ''}</p>}
      {checkIn && checkOut && <p className="text-xs mt-2 text-gray-600">{checkIn} → {checkOut}，共 {nightsBetween(checkIn, checkOut)} 晚</p>}
    </div>
  )
}
